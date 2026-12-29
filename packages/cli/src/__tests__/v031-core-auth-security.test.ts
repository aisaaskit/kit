import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { parseArgv, resolveOutputFormat } from '../core/argv.js'
import { writeFileAtomicSecure } from '../core/atomic-fs.js'
import {
  ConsoleHttpError,
  consoleFetchJson,
  resolveConsoleConnection,
} from '../core/console-client.js'
import { resolveActiveWorkspaceId } from '../core/context-store.js'
import { resolveConfigDir } from '../core/paths.js'
import { isCliApiCompatible } from '../core/plugins.js'
import { flushLoopLogsOnce } from '../core/telemetry.js'
import { isCloudflareAuthFailure } from '../core/wrangler.js'
import { parseJsonc, parseYaml } from '../core/yaml.js'
import {
  MCP_READONLY_TOOLS,
  buildCliArgvForMcpTool,
  handleMcpRpcMessage,
  runCli,
  runMcpStdioServer,
} from '../index.js'
import { buildBrowserOpenCommand } from '../services/essentials/base.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI_ROOT = resolve(HERE, '..', '..')
const REPO_ROOT = resolve(CLI_ROOT, '..', '..')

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
  'AISAAS_PLUGINS_DIR',
  'AISAAS_NO_TELEMETRY',
] as const

const savedEnv: Record<string, string | undefined> = {}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  for (const key of ISOLATED_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.HOME = makeTempDir('aisaas-v031-home-')
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const key of ISOLATED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.3.1 Core, Auth, Context, MCP, Plugins & Packaging Security Hardening', () => {
  describe('1. Unified core/paths.ts, core/atomic-fs.ts, core/console-client.ts', () => {
    it('resolveConfigDir honors strict precedence: homeOverride > AISAAS_HOME_DIR > XDG_CONFIG_HOME/aisaas > HOME/.config/aisaas', () => {
      const homeA = makeTempDir('p-home-')
      const aisaasHome = makeTempDir('p-aisaas-')
      const xdgHome = makeTempDir('p-xdg-')
      const overrideHome = makeTempDir('p-override-')

      expect(resolveConfigDir({ env: { HOME: homeA } })).toBe(join(homeA, '.config', 'aisaas'))
      expect(resolveConfigDir({ env: { HOME: homeA, XDG_CONFIG_HOME: xdgHome } })).toBe(
        join(xdgHome, 'aisaas'),
      )
      expect(
        resolveConfigDir({
          env: { HOME: homeA, XDG_CONFIG_HOME: xdgHome, AISAAS_HOME_DIR: aisaasHome },
        }),
      ).toBe(join(aisaasHome, '.config', 'aisaas'))
      expect(
        resolveConfigDir({
          homeOverride: overrideHome,
          env: { HOME: homeA, XDG_CONFIG_HOME: xdgHome, AISAAS_HOME_DIR: aisaasHome },
        }),
      ).toBe(join(overrideHome, '.config', 'aisaas'))
    })

    it('writeFileAtomicSecure sets 0700 parent / 0600 file and rejects symlinks', () => {
      const base = makeTempDir('atomic-fs-')
      const secureDir = join(base, 'secure')
      const targetFile = join(secureDir, 'secret.json')

      writeFileAtomicSecure(targetFile, '{"ok":true}\n', 0o600)
      expect(statSync(secureDir).mode & 0o777).toBe(0o700)
      expect(statSync(targetFile).mode & 0o777).toBe(0o600)
      expect(readFileSync(targetFile, 'utf8')).toBe('{"ok":true}\n')

      // Rejects writing through a symlink target
      const realVictim = join(base, 'victim.txt')
      writeFileSync(realVictim, 'original', 'utf8')
      const linkPath = join(secureDir, 'evil-link.json')
      symlinkSync(realVictim, linkPath)

      expect(() => writeFileAtomicSecure(linkPath, 'overwritten')).toThrow(/symlink/i)
      expect(readFileSync(realVictim, 'utf8')).toBe('original')

      // Rejects symlink parent directory
      const realDir = join(base, 'real-dir')
      mkdirSync(realDir, { recursive: true })
      const linkDir = join(base, 'link-dir')
      symlinkSync(realDir, linkDir)
      expect(() => writeFileAtomicSecure(join(linkDir, 'file.json'), '{}')).toThrow(/symlink/i)
    })

    it('consoleFetchJson attaches X-Workspace-Id, enforces redirect:error, retries transient GET 503/429, and maps 401/403/409 exit codes', async () => {
      process.env.AISAAS_WORKSPACE = 'ws_env_active'
      expect(resolveActiveWorkspaceId()).toBe('ws_env_active')

      const conn = resolveConsoleConnection({
        url: 'https://console.example.test',
        token: 'tok_client_test',
      })
      expect(conn.workspaceId).toBe('ws_env_active')

      // Retry transient 503 on GET and succeed on 2nd attempt
      let attempts = 0
      let capturedHeaders: Record<string, string> = {}
      let capturedRedirect: RequestRedirect | undefined
      const retryFetch: typeof fetch = async (_input, init) => {
        attempts += 1
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>
        capturedRedirect = init?.redirect
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: 'temporary' }), { status: 503 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const okBody = await consoleFetchJson<{ ok: boolean }>(conn, '/v1/ping', {
        method: 'GET',
        retryDelayMs: 5,
        fetchImpl: retryFetch,
      })
      expect(okBody.ok).toBe(true)
      expect(attempts).toBe(2)
      expect(capturedHeaders['X-Workspace-Id']).toBe('ws_env_active')
      expect(capturedRedirect).toBe('error')

      // Does NOT retry non-idempotent POST on 503
      let postAttempts = 0
      await expect(
        consoleFetchJson(conn, '/v1/items', {
          method: 'POST',
          body: { a: 1 },
          retryDelayMs: 5,
          fetchImpl: async () => {
            postAttempts += 1
            return new Response('unavailable', { status: 503 })
          },
        }),
      ).rejects.toThrow(ConsoleHttpError)
      expect(postAttempts).toBe(1)

      // Maps 401 -> AUTH_TOKEN_EXPIRED (AWAITING_AUTH=4), 403 -> FORBIDDEN (6), 409 -> ConsoleHttpError (CONTRACT_CONFLICT=9)
      for (const [status, expectedExit, expectedCode] of [
        [401, EXIT_CODES.AWAITING_AUTH, 'AUTH_TOKEN_EXPIRED'],
        [403, EXIT_CODES.FORBIDDEN, 'FORBIDDEN'],
        [409, EXIT_CODES.CONTRACT_CONFLICT, 'HTTP_409'],
      ] as const) {
        try {
          await consoleFetchJson(conn, '/v1/check', {
            maxRetries: 0,
            fetchImpl: async () => new Response(JSON.stringify({ error: `err_${status}` }), { status }),
          })
          expect.unreachable('expected auth or HTTP error')
        } catch (err) {
          if (status === 409) {
            expect(err).toBeInstanceOf(ConsoleHttpError)
          }
          expect((err as { code?: string }).code).toBe(expectedCode)
          expect((err as { exitCode?: number }).exitCode).toBe(expectedExit)
        }
      }
    })

    it('core/telemetry.ts has zero imports from services/ (layer inversion eliminated)', () => {
      const telemetrySrc = readFileSync(join(CLI_ROOT, 'src', 'core', 'telemetry.ts'), 'utf8')
      expect(telemetrySrc).not.toMatch(/from\s+['"]\.\.\/services\//)
    })
  })

  describe('2. P0-1: base.config uses preferences.json and never reads/corrupts config.json or leaks context tokens', () => {
    it('isolates preferences.json from config.json contexts[*].token', async () => {
      const secretToken = 'tok_live_context_secret_never_leak_999'
      const addRes = await runCli([
        'console',
        'profile',
        'add',
        'prod',
        '--url',
        'https://console.example.test',
        '--token',
        secretToken,
        '--use',
        '--json',
      ])
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)

      const cfgPath = join(resolveConfigDir(), 'config.json')
      const beforeConfigRaw = readFileSync(cfgPath, 'utf8')

      // base.config list must NOT see or leak config.json tokens
      const listRes = await runCli(['config', '--json'])
      expect(listRes.exitCode).toBe(EXIT_CODES.OK)
      expect(listRes.stdout).not.toContain(secretToken)
      expect(listRes.stdout).not.toContain('console.example.test')
      const listData = JSON.parse(listRes.stdout).data as { config_file: string; count: number }
      expect(listData.config_file).toBe(join(resolveConfigDir(), 'preferences.json'))
      expect(listData.count).toBe(0)

      // base.config set writes preferences.json without touching config.json
      const setRes = await runCli(['config', 'set', 'theme', 'dark', '--json'])
      expect(setRes.exitCode).toBe(EXIT_CODES.OK)
      expect(existsSync(join(resolveConfigDir(), 'preferences.json'))).toBe(true)
      expect(statSync(join(resolveConfigDir(), 'preferences.json')).mode & 0o777).toBe(0o600)
      expect(readFileSync(cfgPath, 'utf8')).toBe(beforeConfigRaw)
    })
  })

  describe('3. P0-2: bin.ts --context fail-fast, --env mismatch protection & caller env preservation', () => {
    const binPath = join(CLI_ROOT, 'dist', 'bin.js')

    it('fails fast with CONTEXT_NOT_FOUND on missing --context or AISAAS_CONTEXT instead of falling back to prod.env', () => {
      const cfgDir = resolveConfigDir()
      mkdirSync(cfgDir, { recursive: true })
      writeFileSync(
        join(cfgDir, 'prod.env'),
        'AISAAS_CONSOLE_URL=https://prod.fallback.test\nAISAAS_CONSOLE_TOKEN=tok_prod_fallback\n',
        'utf8',
      )

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        AISAAS_DISABLE_GLOBAL_LOGS: '1',
      }

      const byFlag = spawnSync(
        process.execPath,
        [binPath, 'whoami', '--context', 'nonexistent', '--json'],
        { encoding: 'utf8', env: baseEnv },
      )
      expect(byFlag.status).toBe(EXIT_CODES.INVALID_ARGS)
      const byFlagJson = JSON.parse(byFlag.stdout) as { ok: boolean; error: { code: string } }
      expect(byFlagJson.ok).toBe(false)
      expect(byFlagJson.error.code).toBe('CONTEXT_NOT_FOUND')
      expect(byFlag.stdout).not.toContain('prod.fallback.test')

      const byEnv = spawnSync(process.execPath, [binPath, 'whoami', '--json'], {
        encoding: 'utf8',
        env: { ...baseEnv, AISAAS_CONTEXT: 'missing-env-ctx' },
      })
      expect(byEnv.status).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(byEnv.stdout).error.code).toBe('CONTEXT_NOT_FOUND')
    })

    it('does not overwrite --env sandbox with active production profile and never overwrites explicit caller env vars', async () => {
      await runCli([
        'console',
        'profile',
        'add',
        'prod',
        '--url',
        'https://prod-profile.example.test',
        '--env',
        'production',
        '--token',
        'tok_prod_profile_1234',
        '--use',
        '--json',
      ])
      const cfgDir = resolveConfigDir()
      writeFileSync(
        join(cfgDir, 'sandbox.env'),
        'AISAAS_CONSOLE_URL=https://sandbox-file.example.test\nAISAAS_CONSOLE_TOKEN=tok_sbx_file_1234\n',
        'utf8',
      )

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        AISAAS_DISABLE_GLOBAL_LOGS: '1',
      }

      // --env sandbox uses sandbox.env, NOT production active_context!
      const sbxOut = JSON.parse(
        execFileSync(process.execPath, [binPath, 'whoami', '--env', 'sandbox', '--json'], {
          encoding: 'utf8',
          env: baseEnv,
        }),
      ) as { ok: boolean; data: { dashboard_url: string } }
      expect(sbxOut.ok).toBe(true)
      expect(sbxOut.data.dashboard_url).toBe('https://sandbox-file.example.test')

      // Explicit caller env vars are NEVER overwritten by sandbox.env!
      const callerOut = JSON.parse(
        execFileSync(process.execPath, [binPath, 'whoami', '--env', 'sandbox', '--json'], {
          encoding: 'utf8',
          env: {
            ...baseEnv,
            AISAAS_CONSOLE_URL: 'https://caller-override.example.test',
            AISAAS_CONSOLE_TOKEN: 'tok_caller_explicit_999',
          },
        }),
      ) as { ok: boolean; data: { authenticated: boolean; dashboard_url: string } }
      expect(callerOut.ok).toBe(true)
      expect(callerOut.data.authenticated).toBe(true)
      // Verify via resolveConsoleConnection in subprocess-like env too
      const conn = resolveConsoleConnection({
        flags: { env: 'sandbox' },
        env: {
          ...baseEnv,
          AISAAS_CONSOLE_URL: 'https://caller-override.example.test',
          AISAAS_CONSOLE_TOKEN: 'tok_caller_explicit_999',
        },
      })
      expect(conn.baseUrl).toBe('https://caller-override.example.test')
      expect(conn.token).toBe('tok_caller_explicit_999')
    })
  })

  describe('4. P0-3 & P0-4: bare logout works, strips config.json profile tokens & whoami reads config.json', () => {
    it('supports bare `aisaas logout --json`, strips config.json tokens preserving URL/name, and updates whoami', async () => {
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
      const baseUrl = `http://127.0.0.1:${port}`

      try {
        await runCli([
          'console',
          'profile',
          'add',
          'prod-ctx',
          '--url',
          baseUrl,
          '--workspace',
          'ws_keep',
          '--env',
          'production',
          '--token',
          'tok_ctx_prod_secret_12345',
          '--use',
          '--json',
        ])
        await runCli([
          'console',
          'profile',
          'add',
          'sbx-ctx',
          '--url',
          baseUrl,
          '--env',
          'sandbox',
          '--token',
          'tok_ctx_sbx_secret_67890',
          '--json',
        ])

        // whoami reads config.json cleanly without prod.env
        const whoBefore = await runCli(['whoami', '--json'])
        expect(whoBefore.exitCode).toBe(EXIT_CODES.OK)
        expect(whoBefore.stdout).not.toContain('tok_ctx_prod_secret_12345')
        const whoBeforeData = JSON.parse(whoBefore.stdout).data as {
          authenticated: boolean
          active_context: string
          dashboard_url: string
        }
        expect(whoBeforeData.authenticated).toBe(true)
        expect(whoBeforeData.active_context).toBe('prod-ctx')
        expect(whoBeforeData.dashboard_url).toBe(baseUrl)

        // Explicit `aisaaskit logout --env production --json` strips only production profile token
        const logoutProdRes = await runCli(['logout', '--env', 'production', '--json'])
        expect(logoutProdRes.exitCode).toBe(EXIT_CODES.OK)
        const logoutProdData = JSON.parse(logoutProdRes.stdout).data as {
          logged_out: boolean
          env: string
          revoked_remote: boolean
          cleared_contexts: string[]
        }
        expect(logoutProdData.logged_out).toBe(true)
        expect(logoutProdData.env).toBe('production')
        expect(logoutProdData.revoked_remote).toBe(true)
        expect(logoutProdData.cleared_contexts).toEqual(['prod-ctx'])
        expect(revokedAuths).toContain('Bearer tok_ctx_prod_secret_12345')

        // prod-ctx URL/workspace kept, token stripped; sbx-ctx token still intact
        const savedCfg = JSON.parse(
          readFileSync(join(resolveConfigDir(), 'config.json'), 'utf8'),
        ) as {
          contexts: Record<string, { dashboard_url: string; workspace?: string; token?: string }>
        }
        expect(savedCfg.contexts['prod-ctx']?.dashboard_url).toBe(baseUrl)
        expect(savedCfg.contexts['prod-ctx']?.workspace).toBe('ws_keep')
        expect(savedCfg.contexts['prod-ctx']?.token).toBeUndefined()
        expect(savedCfg.contexts['sbx-ctx']?.token).toBe('tok_ctx_sbx_secret_67890')

        // whoami now reports unauthenticated for prod-ctx
        const whoAfter = await runCli(['whoami', '--json'])
        expect(JSON.parse(whoAfter.stdout).data.authenticated).toBe(false)

        // Bare `aisaaskit logout --json` defaults to env='all' and strips remaining sandbox context token too
        const logoutAll = await runCli(['logout', '--json'])
        expect(logoutAll.exitCode).toBe(EXIT_CODES.OK)
        const logoutAllData = JSON.parse(logoutAll.stdout).data as {
          env: string
          cleared_contexts: string[]
        }
        expect(logoutAllData.env).toBe('all')
        expect(logoutAllData.cleared_contexts).toEqual(['sbx-ctx'])
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    })
  })

  describe('5. P0-5: base.login Windows browser launch & callback server safety', () => {
    it('uses rundll32.exe without cmd.exe on win32 and rejects non-https / non-loopback / control-char URLs', () => {
      const authUrl =
        'https://console.aisaaskit.app/cli/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcallback&state=abc123'
      const winCmd = buildBrowserOpenCommand(authUrl, 'win32')
      expect(winCmd).toEqual({
        bin: 'rundll32.exe',
        args: ['url.dll,FileProtocolHandler', authUrl],
      })
      expect(winCmd?.bin).not.toBe('cmd')

      expect(buildBrowserOpenCommand('http://127.0.0.1:8787/cli/authorize?a=1&b=2', 'darwin')).toEqual({
        bin: 'open',
        args: ['http://127.0.0.1:8787/cli/authorize?a=1&b=2'],
      })
      expect(buildBrowserOpenCommand('http://evil.example.com/cli/authorize', 'win32')).toBeNull()
      expect(buildBrowserOpenCommand('file:///etc/passwd', 'linux')).toBeNull()
      expect(buildBrowserOpenCommand('https://console.aisaaskit.app/\r\ncalc.exe', 'win32')).toBeNull()
    })
  })

  describe('6. P0-6 & P0-7: control.ts infinite recursion, git arg injection & brand cleanup', () => {
    it('rejects target dir inside local source and rejects dash-prefixed --source', async () => {
      const srcDir = makeTempDir('ctrl-src-')
      writeFileSync(join(srcDir, 'package.json'), '{"name":"dash"}\n', 'utf8')

      const nestedDest = join(srcDir, 'sub-dest')
      const nestedRes = await runCli(
        ['console', 'init', nestedDest, '--source', srcDir, '--json'],
        { cwd: srcDir },
      )
      expect(nestedRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(nestedRes.stdout).error.code).toBe('INVALID_TARGET_DIR')

      const injectDest = join(makeTempDir('ctrl-inject-'), 'out')
      const injectRes = await runCli(
        ['console', 'init', injectDest, '--source=--upload-pack=touch /tmp/pwn', '--json'],
        { cwd: srcDir },
      )
      expect(injectRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(injectRes.stdout).error.code).toBe('INVALID_CONTROL_SOURCE')
    })

    it('contains zero hardcoded convee/goalfy brand identifiers in console.ts and app-links.ts', () => {
      const controlSrc = readFileSync(
        join(CLI_ROOT, 'src', 'services', 'console', 'console.ts'),
        'utf8',
      )
      expect(controlSrc).not.toContain('convee.cn')
      expect(controlSrc).not.toContain('convee-dashboard')
      expect(controlSrc).not.toContain('CONVEE_DASHBOARD')

      const appLinksSrc = readFileSync(join(CLI_ROOT, 'src', 'core', 'app-links.ts'), 'utf8')
      expect(appLinksSrc).not.toContain('convee-dashboard')
      expect(appLinksSrc).not.toContain('goalfyapp-sdk')
    })
  })

  describe('7. P0-8: core/wrangler.ts auth failure pattern precision', () => {
    it('does not falsely classify bare 10000 numbers as Cloudflare auth failures', () => {
      expect(isCloudflareAuthFailure('Uploaded 10000 bytes in 1.2s')).toBe(false)
      expect(isCloudflareAuthFailure('Listening on port 10000')).toBe(false)
      expect(isCloudflareAuthFailure('Authentication error [code: 10000]')).toBe(true)
      expect(isCloudflareAuthFailure('Request failed with code: 10000')).toBe(true)
    })
  })

  describe('8. P0-9: packaging hygiene (zero dist/__tests__, .example preserved, Node 20 wrappers)', () => {
    it('excludes dist/__tests__ from build output and preserves *.example in bundle-resources.mjs', () => {
      expect(existsSync(join(CLI_ROOT, 'tsconfig.build.json'))).toBe(true)
      expect(existsSync(join(CLI_ROOT, 'dist', '__tests__'))).toBe(false)
      expect(existsSync(join(CLI_ROOT, 'dist', 'bin.js'))).toBe(true)

      const bundleSrc = readFileSync(join(CLI_ROOT, 'bundle-resources.mjs'), 'utf8')
      expect(bundleSrc).toContain('.example')

      const aisaaskitBin = readFileSync(join(REPO_ROOT, 'packages', 'aisaaskit', 'bin.js'), 'utf8')
      expect(aisaaskitBin).toContain('createRequire')
      expect(aisaaskitBin).not.toContain('import.meta.resolve')

      // create-aisaaskit supports --version --json cleanly
      const createBin = join(REPO_ROOT, 'packages', 'create-aisaaskit', 'bin.js')
      const verRes = spawnSync(process.execPath, [createBin, '--version', '--json'], {
        encoding: 'utf8',
      })
      expect(verRes.status).toBe(0)
      const parsed = JSON.parse(verRes.stdout) as { ok: boolean; command_id: string }
      expect(parsed.ok).toBe(true)
      expect(parsed.command_id).toBe('base.version')
    })
  })

  describe('9. P0-10: MCP hardening (non-object JSON, case-insensitive headers, flag injection, toolchain scope, disableTelemetry)', () => {
    it('rejects non-object JSON payloads with -32600 without bricking stream and parses case-insensitive headers', async () => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const chunks: string[] = []
      stdout.on('data', (c) => chunks.push(c.toString('utf8')))

      const serverPromise = runMcpStdioServer({
        cwd: process.cwd(),
        runCliFn: runCli,
        stdin,
        stdout,
        stderr,
      })

      // Non-object JSON payloads
      stdin.write('null\n')
      stdin.write('42\n')
      stdin.write('[1,2,3]\n')

      // Case-insensitive multi-header Content-Length frame after invalid payloads
      const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 'after-bad', method: 'ping' })
      stdin.write(
        `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(pingBody, 'utf8')}\r\n\r\n${pingBody}`,
      )
      stdin.end()

      await serverPromise
      const out = chunks.join('')
      expect((out.match(/-32600/g) ?? []).length).toBe(3)
      expect(out).toContain('"id":"after-bad"')
    })

    it('prevents flag injection, exposes toolchain scope on aisaas_doctor, and suppresses telemetry without mutating process.env', async () => {
      const doctorTool = MCP_READONLY_TOOLS.find((t) => t.name === 'aisaas_doctor')!
      expect(doctorTool.inputSchema.properties.scope.enum).toContain('toolchain')

      const schemaTool = MCP_READONLY_TOOLS.find((t) => t.name === 'aisaas_schema')!
      expect(() => buildCliArgvForMcpTool(schemaTool, { query: '--all' })).toThrow(/must not start with "-"/)

      const badPosResp = await handleMcpRpcMessage(
        {
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'aisaas_schema', arguments: { query: '--all' } },
        },
        { cwd: process.cwd(), runCliFn: runCli },
      )
      expect(badPosResp?.error?.code).toBe(-32602)

      // Flag values encoded as --flag=value cannot inject sibling flags
      const argv = buildCliArgvForMcpTool(doctorTool, { dir: '--force', scope: 'toolchain' })
      expect(argv).toContain('--dir=--force')
      expect(argv).toContain('--scope=toolchain')
      const parsed = parseArgv(argv)
      expect(parsed.flags.dir).toBe('--force')
      expect(parsed.flags.force).toBeUndefined()

      // disableTelemetry option suppresses telemetry without mutating process.env
      delete process.env.AISAAS_NO_TELEMETRY
      let observedEnvDuringCall: string | undefined = 'unset'
      await handleMcpRpcMessage(
        {
          jsonrpc: '2.0',
          id: 100,
          method: 'tools/call',
          params: { name: 'aisaas_schema', arguments: { query: 'mcp' } },
        },
        {
          cwd: process.cwd(),
          runCliFn: async (a, o) => {
            observedEnvDuringCall = process.env.AISAAS_NO_TELEMETRY
            expect(o?.disableTelemetry).toBe(true)
            return runCli(a, o)
          },
        },
      )
      expect(observedEnvDuringCall).toBeUndefined()
      expect(process.env.AISAAS_NO_TELEMETRY).toBeUndefined()
    })
  })

  describe('10. Key P1 fixes across registry, argv, plugins, yaml, workspace, base, telemetry', () => {
    it('registry: base.update does not auto-bind to user app dir, enforces confirmation:production, and validates scalar/required flags', async () => {
      const appDir = makeTempDir('user-app-repo-')
      writeFileSync(join(appDir, 'aisaas.config.ts'), "export default { projectId: 'user-app' }\n", 'utf8')

      const updRes = await runCli(['update', '--json'], { cwd: appDir })
      expect(updRes.exitCode).toBe(EXIT_CODES.OK)
      const updData = JSON.parse(updRes.stdout).data as { repo_dir: string }
      expect(updData.repo_dir).not.toBe(appDir)

      // confirmation: 'production' enforced centrally on console deploy --env production without --yes
      const ctrlDir = makeTempDir('ctrl-confirm-')
      writeFileSync(
        join(ctrlDir, 'control.config.json'),
        JSON.stringify({
          schema_version: 1,
          name: 'demo-ctrl',
          adapter: 'cloudflare',
          domain: null,
          sandbox_domain: null,
          workspace_mode: 'self-hosted',
          created_at: '2026-12-23T00:00:00Z',
        }),
        'utf8',
      )
      const unconfirmedProd = await runCli(
        ['console', 'deploy', '--dir', ctrlDir, '--env', 'production', '--json'],
        { cwd: ctrlDir },
      )
      expect(unconfirmedProd.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(JSON.parse(unconfirmedProd.stdout).error.code).toBe('CONFIRMATION_REQUIRED')

      // Bare value flag (--scope with no value) is rejected by scalar validation
      const bareScope = await runCli(['doctor', '--scope', '--json'])
      expect(bareScope.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(bareScope.stdout).error.code).toBe('INVALID_FLAG_VALUE')
    })

    it('argv: parses negative numeric literals, recognizes new boolean flags, and rejects unknown --format', async () => {
      const p1 = parseArgv(['--offset', '-5', '--delta', '-1.25', '--allow-insecure-http', 'pos1'])
      expect(p1.flags.offset).toBe('-5')
      expect(p1.flags.delta).toBe('-1.25')
      expect(p1.flags['allow-insecure-http']).toBe(true)
      expect(p1.positionals).toEqual(['pos1'])

      expect(() => resolveOutputFormat({ format: 'yaml' })).toThrow(/Invalid --format/i)
      const badFmtRes = await runCli(['version', '--format', 'yaml'])
      expect(badFmtRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    })

    it('plugins: real semver checks, realpathSync symlink escape rejection, and doctor --scope plugins --plugins-dir tempReg check', async () => {
      expect(isCliApiCompatible('^2.0.0', '2.0.0')).toBe(true)
      expect(isCliApiCompatible('^2.1.0', '2.0.0')).toBe(false)
      expect(isCliApiCompatible('~2.0.0', '2.0.5')).toBe(true)
      expect(isCliApiCompatible('~2.0.0', '2.1.0')).toBe(false)
      expect(isCliApiCompatible('2.0.1', '2.0.0')).toBe(false)
      expect(isCliApiCompatible('2.0.0', '2.0.0')).toBe(true)
      expect(isCliApiCompatible('>=2.0.0 <2.1.0', '2.0.9')).toBe(true)
      expect(isCliApiCompatible('>=2.0.0 <2.1.0', '2.1.0')).toBe(false)

      // Symlink escape inside plugin dir is rejected
      const root = makeTempDir('plugin-sym-')
      const outside = makeTempDir('plugin-outside-')
      writeFileSync(join(outside, 'secret-entry.mjs'), 'export async function execute() { return {} }\n', 'utf8')
      const pDir = join(root, 'p-sym')
      mkdirSync(pDir, { recursive: true })
      symlinkSync(join(outside, 'secret-entry.mjs'), join(pDir, 'entry.mjs'))
      writeFileSync(
        join(pDir, 'manifest.yaml'),
        'plugin_id: sym-escape\nversion: 1.0.0\nservice: symtest\ncli_api: "^2.0.0"\ncommands: ./commands.json\nentry: ./entry.mjs\n',
        'utf8',
      )
      writeFileSync(
        join(pDir, 'commands.json'),
        JSON.stringify([
          {
            id: 'symtest.run',
            path: ['symtest', 'run'],
            summary: 'test',
            inputSchema: { type: 'object', properties: {} },
            outputSchema: { type: 'object', properties: {} },
            effects: { local: 'none', remote: 'none' },
            risk: 'low',
            permissions: [],
            confirmation: 'none',
            mayIncurCost: false,
            supports: { dryRun: false, async: false, resume: false },
            outputMode: 'json',
            useWhen: ['test'],
            avoidWhen: [],
            examples: ['aisaas symtest run'],
          },
        ]),
        'utf8',
      )

      const symDoctor = await runCli(['doctor', '--scope', 'plugins', '--plugins-dir', root, '--json'])
      expect(symDoctor.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      expect(JSON.parse(symDoctor.stdout).data.rejected[0]?.rejection_reason).toContain('Path escape')

      // Cross-plugin requires validated against tempReg when --plugins-dir is passed
      const multiRoot = makeTempDir('plugin-multi-')
      const makeSpec = (id: string, path: string[]) => ({
        id,
        path,
        summary: 'test',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: {} },
        effects: { local: 'none', remote: 'none' },
        risk: 'low',
        permissions: [],
        confirmation: 'none',
        mayIncurCost: false,
        supports: { dryRun: false, async: false, resume: false },
        outputMode: 'json',
        useWhen: ['test'],
        avoidWhen: [],
        examples: [`aisaas ${path.join(' ')}`],
      })
      mkdirSync(join(multiRoot, 'p-a'), { recursive: true })
      writeFileSync(
        join(multiRoot, 'p-a', 'manifest.yaml'),
        'plugin_id: plug-a\nversion: 1.0.0\nservice: alpha\ncli_api: "^2.0.0"\ncommands: ./commands.json\nentry: ./index.mjs\n',
        'utf8',
      )
      writeFileSync(join(multiRoot, 'p-a', 'commands.json'), JSON.stringify([makeSpec('alpha.ping', ['alpha', 'ping'])]), 'utf8')

      mkdirSync(join(multiRoot, 'p-b'), { recursive: true })
      writeFileSync(
        join(multiRoot, 'p-b', 'manifest.yaml'),
        'plugin_id: plug-b\nversion: 1.0.0\nservice: beta\ncli_api: "^2.0.0"\ncommands: ./commands.json\nentry: ./index.mjs\nrequires: [alpha.ping]\n',
        'utf8',
      )
      writeFileSync(join(multiRoot, 'p-b', 'commands.json'), JSON.stringify([makeSpec('beta.ping', ['beta', 'ping'])]), 'utf8')

      const multiDoctor = await runCli(['doctor', '--scope', 'plugins', '--plugins-dir', multiRoot, '--json'])
      expect(multiDoctor.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(multiDoctor.stdout).data.verified).toBe(true)
    })

    it('yaml: parseJsonc keeps trailing commas inside strings intact and parseYaml unescapes double-quoted scalars', () => {
      const jsonc = `{
        // comment
        "pattern": "a, ] and b, }",
        "arr": [1, 2,],
      }`
      const parsedJsonc = parseJsonc<{ pattern: string; arr: number[] }>(jsonc)
      expect(parsedJsonc.pattern).toBe('a, ] and b, }')
      expect(parsedJsonc.arr).toEqual([1, 2])

      const parsedYaml = parseYaml('msg: "line1\\n\\"quoted\\""\nsingle: \'it\'\'s ok\'\n')
      expect(parsedYaml.msg).toBe('line1\n"quoted"')
      expect(parsedYaml.single).toBe("it's ok")
    })

    it('workspace: --env local never silently loads prod.env and workspace.list matches active slug case-insensitively', async () => {
      const cfgDir = resolveConfigDir()
      mkdirSync(cfgDir, { recursive: true })
      writeFileSync(
        join(cfgDir, 'prod.env'),
        'AISAAS_CONSOLE_URL=https://prod-only.example.test\nAISAAS_CONSOLE_TOKEN=tok_prod_only\n',
        'utf8',
      )

      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        throw new Error('fetch must not be called for unconfigured --env local')
      })

      const localRes = await runCli(['console', 'workspace', 'list', '--env', 'local', '--json'])
      expect(localRes.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(JSON.parse(localRes.stdout).error.code).toBe('AUTH_REQUIRED')
      expect(fetchMock).not.toHaveBeenCalled()

      // Case-insensitive slug match in workspace.list
      fetchMock.mockRestore()
      await runCli([
        'console',
        'profile',
        'add',
        'prod',
        '--url',
        'https://console.example.test',
        '--workspace',
        'ACME',
        '--token',
        'tok_ws_case_test',
        '--use',
        '--json',
      ])
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            workspaces: [{ workspace_id: 'ws_acme', slug: 'acme', name: 'Acme Corp', role: 'owner' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      const listRes = await runCli(['console', 'workspace', 'list', '--json'])
      expect(listRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(listRes.stdout).data.workspaces[0]?.active).toBe(true)
    })

    it('telemetry: flushLoopLogsOnce skips cleanly when an active lockfile exists to prevent duplicate batches', async () => {
      const stateDir = makeTempDir('telemetry-lock-')
      writeFileSync(
        join(stateDir, 'loop-logs.jsonl'),
        JSON.stringify({ log_id: 'log-1', command: 'test' }) + '\n',
        'utf8',
      )
      writeFileSync(join(stateDir, 'loop-logs.cursor.lock'), '99999\n', 'utf8')

      let called = false
      const res = await flushLoopLogsOnce({
        stateDir,
        baseUrl: 'https://console.example.test',
        token: 'tok_test',
        fetchImpl: async () => {
          called = true
          return new Response('ok', { status: 200 })
        },
      })
      expect(res.sent).toBe(0)
      expect(res.advanced).toBe(false)
      expect(res.skipped_locked).toBe(true)
      expect(called).toBe(false)
    })
  })
})
