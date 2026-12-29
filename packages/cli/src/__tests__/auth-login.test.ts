import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { CLI_VERSION } from '../core/constants.js'
import { runCli } from '../index.js'
import {
  computePkceS256Challenge,
  generatePkceChallenge,
} from '../services/essentials/base/auth-helpers.js'

const VALID_TOKEN = 'tok_live_secret_9f8e7d6c5b4a3210'
const FORBIDDEN_TOKEN = 'tok_forbidden_0000'
const EXCHANGE_CODE = 'cli_code_valid_123456'

const ENV_KEYS_TO_ISOLATE = [
  'HOME',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'AISAAS_TOKEN',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_API_TOKEN',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_CONSOLE_URL',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_CONTROL_URL',
] as const

describe('CLI auth: login, logout & enhanced whoami', () => {
  let mockServer: Server
  let mockUrl: string
  let lastProjectsUserAgent: string | undefined
  let lastExchangeBody: Record<string, unknown> | null = null
  let revokeCalls: Array<{ auth?: string }> = []

  let savedEnv: Record<string, string | undefined> = {}
  let fakeHome: string

  beforeAll(async () => {
    mockServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (req.method === 'GET' && url.pathname === '/v1/control/projects') {
        lastProjectsUserAgent = req.headers['user-agent']
        const auth = req.headers.authorization
        if (auth === `Bearer ${VALID_TOKEN}`) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ projects: [{ id: 'proj-1' }, { id: 'proj-2' }] }))
          return
        }
        if (auth === `Bearer ${FORBIDDEN_TOKEN}`) {
          res.statusCode = 403
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: 'forbidden' }))
          return
        }
        res.statusCode = 401
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/auth/cli-exchange') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          lastExchangeBody = parsed
          if (parsed.code === EXCHANGE_CODE) {
            res.statusCode = 200
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ token: VALID_TOKEN, workspace_id: 'ws_oauth_123' }))
            return
          }
          res.statusCode = 401
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: 'invalid_code' }))
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/auth/revoke-self') {
        revokeCalls.push({ auth: req.headers.authorization })
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, revoked: true }))
        return
      }

      res.statusCode = 404
      res.end('not found')
    })

    await new Promise<void>((resolve) => {
      mockServer.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = mockServer.address() as AddressInfo
    mockUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
  })

  beforeEach(() => {
    savedEnv = {}
    for (const k of ENV_KEYS_TO_ISOLATE) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    fakeHome = mkdtempSync(join(tmpdir(), 'aisaas-auth-home-'))
    process.env.HOME = fakeHome
    lastProjectsUserAgent = undefined
    lastExchangeBody = null
    revokeCalls = []
  })

  afterEach(() => {
    for (const k of ENV_KEYS_TO_ISOLATE) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    rmSync(fakeHome, { recursive: true, force: true })
  })

  it('logs in with --token (production), verifies live endpoint, writes 0600 prod.env, and never leaks raw token', async () => {
    const res = await runCli([
      'login',
      '--url',
      mockUrl,
      '--token',
      VALID_TOKEN,
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(res.stdout).not.toContain(VALID_TOKEN)
    expect(res.stderr).not.toContain(VALID_TOKEN)
    expect(lastProjectsUserAgent).toBe(`aisaaskit-cli/${CLI_VERSION}`)

    const envelope = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(envelope.ok).toBe(true)
    expect(envelope.command_id).toBe('base.login')

    const data = envelope.data as {
      authenticated: boolean
      env: string
      dashboard_url: string
      credentials_file: string
      mode: string
      projects_count: number
    }
    expect(data.authenticated).toBe(true)
    expect(data.env).toBe('production')
    expect(data.dashboard_url).toBe(mockUrl)
    expect(data.mode).toBe('token')
    expect(data.projects_count).toBe(2)

    const configDir = join(fakeHome, '.config', 'aisaas')
    const prodFile = join(configDir, 'prod.env')
    expect(data.credentials_file).toBe(prodFile)
    expect(existsSync(prodFile)).toBe(true)
    expect(statSync(configDir).mode & 0o777).toBe(0o700)
    expect(statSync(prodFile).mode & 0o777).toBe(0o600)

    const content = readFileSync(prodFile, 'utf8')
    expect(content).toContain(`AISAAS_DASHBOARD_URL=${mockUrl}`)
    expect(content).toContain(`AISAAS_CONTROL_URL=${mockUrl}`)
    expect(content).toContain(`DASHBOARD_API_TOKEN=${VALID_TOKEN}`)
    expect(content).toContain(`AISAAS_CONTROL_TOKEN=${VALID_TOKEN}`)
    expect(content).toContain(`DASHBOARD_PROD_URL=${mockUrl}`)
    expect(content).not.toContain('DASHBOARD_SANDBOX_URL=')
  })

  it('writes sandbox.env with DASHBOARD_SANDBOX_URL and 0600 permissions when --env sandbox', async () => {
    const res = await runCli([
      'login',
      '--url',
      mockUrl,
      '--token',
      VALID_TOKEN,
      '--env',
      'sandbox',
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(res.stdout).not.toContain(VALID_TOKEN)

    const sandboxFile = join(fakeHome, '.config', 'aisaas', 'sandbox.env')
    expect(existsSync(sandboxFile)).toBe(true)
    expect(statSync(sandboxFile).mode & 0o777).toBe(0o600)

    const content = readFileSync(sandboxFile, 'utf8')
    expect(content).toContain(`DASHBOARD_SANDBOX_URL=${mockUrl}`)
    expect(content).not.toContain('DASHBOARD_PROD_URL=')
  })

  it('fails cleanly with EXIT_CODES.AWAITING_AUTH on 401 and EXIT_CODES.FORBIDDEN on 403 and does not write credentials', async () => {
    const res401 = await runCli([
      'login',
      '--url',
      mockUrl,
      '--token',
      'tok_bad_401',
      '--json',
    ])
    expect(res401.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(res401.stdout).not.toContain('tok_bad_401')
    const env401 = CliEnvelopeSchema.parse(JSON.parse(res401.stdout))
    expect(env401.ok).toBe(false)
    expect(env401.status).toBe('blocked')
    expect(env401.error?.exit_code).toBe(EXIT_CODES.AWAITING_AUTH)

    const res403 = await runCli([
      'login',
      '--url',
      mockUrl,
      '--token',
      FORBIDDEN_TOKEN,
      '--json',
    ])
    expect(res403.exitCode).toBe(EXIT_CODES.FORBIDDEN)
    expect(res403.stdout).not.toContain(FORBIDDEN_TOKEN)

    expect(existsSync(join(fakeHome, '.config', 'aisaas', 'prod.env'))).toBe(false)
  })

  it('generates RFC 7636 S256 PKCE verifier (32-byte base64url) and matches RFC 7636 Appendix B test vector', () => {
    // RFC 7636 Appendix B canonical test vector
    expect(
      computePkceS256Challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
    ).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')

    const pkce = generatePkceChallenge()
    expect(pkce.codeChallengeMethod).toBe('S256')
    expect(pkce.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(pkce.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(computePkceS256Challenge(pkce.codeVerifier)).toBe(pkce.codeChallenge)
  })

  it('completes interactive browser OAuth flow via local callback server and cli-exchange with RFC 7636 S256 PKCE', async () => {
    let callbackStatus = 0
    let observedCodeChallenge = ''
    let observedCodeChallengeMethod = ''
    const loginPromise = runCli(
      ['login', '--url', mockUrl, '--no-browser', '--timeout', '15', '--json'],
      {
        onStderr: (line) => {
          const match = /https?:\/\/[^\s]+/.exec(line)
          if (!match) return
          const authUrl = new URL(match[0])
          expect(authUrl.pathname).toBe('/cli/authorize')
          const redirectUri = authUrl.searchParams.get('redirect_uri')!
          const state = authUrl.searchParams.get('state')!
          observedCodeChallenge = authUrl.searchParams.get('code_challenge') ?? ''
          observedCodeChallengeMethod = authUrl.searchParams.get('code_challenge_method') ?? ''
          expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
          expect(state.length).toBeGreaterThanOrEqual(32)
          expect(observedCodeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
          expect(observedCodeChallengeMethod).toBe('S256')

          void fetch(
            `${redirectUri}?code=${encodeURIComponent(EXCHANGE_CODE)}&state=${encodeURIComponent(state)}`,
          ).then((r) => {
            callbackStatus = r.status
          })
        },
      },
    )

    const res = await loginPromise
    expect(callbackStatus).toBe(200)
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(res.stdout).not.toContain(VALID_TOKEN)
    expect(res.stderr).not.toContain(VALID_TOKEN)
    expect(res.stderr).toContain('/cli/authorize?redirect_uri=')
    expect(res.stderr).toContain('code_challenge_method=S256')
    expect(lastExchangeBody?.code).toBe(EXCHANGE_CODE)
    const sentVerifier = String(lastExchangeBody?.code_verifier ?? '')
    expect(sentVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(computePkceS256Challenge(sentVerifier)).toBe(observedCodeChallenge)
    expect(res.stdout).not.toContain(sentVerifier)
    expect(res.stderr).not.toContain(sentVerifier)

    const data = JSON.parse(res.stdout).data as {
      authenticated: boolean
      mode: string
      credentials_file: string
      workspace_id?: string
      profile_updated?: boolean
    }
    expect(data.authenticated).toBe(true)
    expect(data.mode).toBe('browser')
    expect(data.workspace_id).toBe('ws_oauth_123')
    expect(data.profile_updated).toBe(true)
    expect(existsSync(data.credentials_file)).toBe(true)
    expect(statSync(data.credentials_file).mode & 0o777).toBe(0o600)
    expect(readFileSync(data.credentials_file, 'utf8')).toContain(`AISAAS_CONSOLE_TOKEN=${VALID_TOKEN}`)

    // Persists workspace_id into ~/.config/aisaas/config.json (mode 0600)
    const configPath = join(fakeHome, '.config', 'aisaas', 'config.json')
    expect(existsSync(configPath)).toBe(true)
    expect(statSync(configPath).mode & 0o777).toBe(0o600)
    const savedConfig = JSON.parse(readFileSync(configPath, 'utf8')) as {
      active_context?: string
      contexts: Record<string, { workspace?: string; dashboard_url?: string }>
    }
    expect(savedConfig.active_context).toBe('default')
    expect(savedConfig.contexts.default?.workspace).toBe('ws_oauth_123')
  })

  it('rejects browser callback with HTTP 400 when state mismatches without aborting the active listener', async () => {
    let badStatus = 0
    let goodStatus = 0
    const res = await runCli(
      ['login', '--url', mockUrl, '--no-browser', '--timeout', '15', '--json'],
      {
        onStderr: (line) => {
          const match = /https?:\/\/[^\s]+/.exec(line)
          if (!match) return
          const authUrl = new URL(match[0])
          const redirectUri = authUrl.searchParams.get('redirect_uri')!
          const validState = authUrl.searchParams.get('state')!
          void fetch(`${redirectUri}?code=${EXCHANGE_CODE}&state=wrong-state`)
            .then((r) => {
              badStatus = r.status
              return fetch(
                `${redirectUri}?code=${encodeURIComponent(EXCHANGE_CODE)}&state=${encodeURIComponent(validState)}`,
              )
            })
            .then((r) => {
              goodStatus = r.status
            })
        },
      },
    )

    expect(badStatus).toBe(400)
    expect(goodStatus).toBe(200)
    expect(res.exitCode).toBe(EXIT_CODES.OK)
  })

  it('reports saved credentials status in whoami without secrets and cleans them up via logout', async () => {
    // 1. Before login -> unauthenticated
    const before = await runCli(['whoami', '--json'])
    expect(before.exitCode).toBe(EXIT_CODES.OK)
    const beforeData = JSON.parse(before.stdout).data as {
      authenticated: boolean
      dashboard_url: string | null
      credentials_file: string | null
    }
    expect(beforeData.authenticated).toBe(false)
    expect(beforeData.dashboard_url).toBeNull()
    expect(beforeData.credentials_file).toBeNull()

    // 2. Login to both prod and sandbox
    await runCli(['login', '--url', mockUrl, '--token', VALID_TOKEN, '--json'])
    await runCli(['login', '--url', mockUrl, '--token', VALID_TOKEN, '--env', 'sandbox', '--json'])

    // 3. whoami reports prod by default and never leaks token
    const afterProd = await runCli(['whoami', '--json'])
    expect(afterProd.exitCode).toBe(EXIT_CODES.OK)
    expect(afterProd.stdout).not.toContain(VALID_TOKEN)
    const afterData = JSON.parse(afterProd.stdout).data as {
      authenticated: boolean
      dashboard_url: string | null
      credentials_file: string | null
      active_env: string
    }
    expect(afterData.authenticated).toBe(true)
    expect(afterData.dashboard_url).toBe(mockUrl)
    expect(afterData.credentials_file).toBe(join(fakeHome, '.config', 'aisaas', 'prod.env'))
    expect(afterData.active_env).toBe('production')

    // 4. logout sandbox only — revokes server-side via POST /v1/auth/revoke-self before removing file
    const logoutSandbox = await runCli(['logout', '--env', 'sandbox', '--json'])
    expect(logoutSandbox.exitCode).toBe(EXIT_CODES.OK)
    const logoutSandboxData = JSON.parse(logoutSandbox.stdout).data as {
      logged_out: boolean
      revoked_remote: boolean
      removed_files: string[]
    }
    expect(logoutSandboxData.logged_out).toBe(true)
    expect(logoutSandboxData.revoked_remote).toBe(true)
    expect(revokeCalls.length).toBeGreaterThanOrEqual(1)
    expect(revokeCalls[0]?.auth).toBe(`Bearer ${VALID_TOKEN}`)
    expect(logoutSandboxData.removed_files).toEqual([
      join(fakeHome, '.config', 'aisaas', 'sandbox.env'),
    ])
    expect(existsSync(join(fakeHome, '.config', 'aisaas', 'sandbox.env'))).toBe(false)
    expect(existsSync(join(fakeHome, '.config', 'aisaas', 'prod.env'))).toBe(true)

    // 5. Re-login sandbox, then logout --env all
    await runCli(['login', '--url', mockUrl, '--token', VALID_TOKEN, '--env', 'sandbox', '--json'])
    const logoutAll = await runCli(['logout', '--env', 'all', '--json'])
    expect(logoutAll.exitCode).toBe(EXIT_CODES.OK)
    const logoutAllData = JSON.parse(logoutAll.stdout).data as {
      logged_out: boolean
      removed_files: string[]
    }
    expect(logoutAllData.logged_out).toBe(true)
    expect(logoutAllData.removed_files).toEqual([
      join(fakeHome, '.config', 'aisaas', 'prod.env'),
      join(fakeHome, '.config', 'aisaas', 'sandbox.env'),
    ])

    // 6. whoami after logout -> unauthenticated
    const finalWhoami = await runCli(['whoami', '--json'])
    const finalData = JSON.parse(finalWhoami.stdout).data as {
      authenticated: boolean
      credentials_file: string | null
    }
    expect(finalData.authenticated).toBe(false)
    expect(finalData.credentials_file).toBeNull()
  })

  it('exposes base.login and base.logout in schema discovery', async () => {
    const schemaRes = await runCli(['schema', 'base', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const groups = (JSON.parse(schemaRes.stdout).data as { groups: Array<{ group: string }> }).groups
    expect(groups.map((g) => g.group)).toEqual(
      expect.arrayContaining(['login', 'logout', 'whoami', 'doctor', 'version']),
    )
  })

  it('distinguishes credentials_present from session_verified locally and detects expired/forbidden/missing sandbox tokens with --remote', async () => {
    const expiredToken = 'tok_expired_sandbox_secret_9999'
    const cfgDir = join(fakeHome, '.config', 'aisaas')
    mkdirSync(cfgDir, { recursive: true })

    // 1. Write an expired token to sandbox.env (no prod.env yet)
    writeFileSync(
      join(cfgDir, 'sandbox.env'),
      `AISAAS_CONSOLE_URL=${mockUrl}\nAISAAS_CONSOLE_TOKEN=${expiredToken}\n`,
      { mode: 0o600 },
    )

    // 2. Local whoami (no --remote) explicitly reports credentials_present: true, session_verified: false
    const localWho = await runCli(['whoami', '--env', 'sandbox', '--json'])
    expect(localWho.exitCode).toBe(EXIT_CODES.OK)
    expect(localWho.stdout).not.toContain(expiredToken)
    const localEnv = JSON.parse(localWho.stdout) as {
      ok: boolean
      notices: string[]
      data: {
        authenticated: boolean
        credentials_present: boolean
        session_verified: boolean
        session_status: string
        verification_mode: string
        session_error: unknown
      }
    }
    expect(localEnv.ok).toBe(true)
    expect(localEnv.data.authenticated).toBe(true)
    expect(localEnv.data.credentials_present).toBe(true)
    expect(localEnv.data.session_verified).toBe(false)
    expect(localEnv.data.session_status).toBe('unverified')
    expect(localEnv.data.verification_mode).toBe('local')
    expect(localEnv.data.session_error).toBeNull()
    expect(localEnv.notices.some((n) => n.includes('--remote'))).toBe(true)

    // 3. Remote whoami catches HTTP 401 expired sandbox token
    const expiredRemote = await runCli(['whoami', '--env', 'sandbox', '--remote', '--json'])
    expect(expiredRemote.exitCode).toBe(EXIT_CODES.OK)
    expect(expiredRemote.stdout).not.toContain(expiredToken)
    const expiredEnv = JSON.parse(expiredRemote.stdout) as {
      ok: boolean
      verdict: string
      notices: string[]
      data: {
        authenticated: boolean
        credentials_present: boolean
        session_verified: boolean
        session_status: string
        verification_mode: string
        reauth_command: string | null
        session_error: { code: string; http_status: number | null; message: string; hint: string } | null
      }
    }
    expect(expiredEnv.ok).toBe(true)
    expect(expiredEnv.verdict).toBe('failed')
    expect(expiredEnv.data.authenticated).toBe(false)
    expect(expiredEnv.data.credentials_present).toBe(true)
    expect(expiredEnv.data.session_verified).toBe(false)
    expect(expiredEnv.data.session_status).toBe('expired')
    expect(expiredEnv.data.verification_mode).toBe('remote')
    expect(expiredEnv.data.session_error?.code).toBe('AUTH_TOKEN_EXPIRED')
    expect(expiredEnv.data.session_error?.http_status).toBe(401)
    expect(expiredEnv.data.reauth_command).toBe('aisaaskit login --env sandbox')
    expect(expiredEnv.notices.some((n) => n.includes('401'))).toBe(true)

    // Human-readable output surfaces expired status clearly
    const expiredHuman = await runCli(['whoami', '--env', 'sandbox', '--remote'])
    expect(expiredHuman.exitCode).toBe(EXIT_CODES.OK)
    expect(expiredHuman.stdout).toContain('expired')
    expect(expiredHuman.stdout).not.toContain(expiredToken)

    // 4. Remote whoami with 403 forbidden token
    writeFileSync(
      join(cfgDir, 'sandbox.env'),
      `AISAAS_CONSOLE_URL=${mockUrl}\nAISAAS_CONSOLE_TOKEN=${FORBIDDEN_TOKEN}\n`,
      { mode: 0o600 },
    )
    const forbiddenRemote = await runCli(['whoami', '--env', 'sandbox', '--remote', '--json'])
    const forbiddenEnv = JSON.parse(forbiddenRemote.stdout) as {
      verdict: string
      data: {
        authenticated: boolean
        credentials_present: boolean
        session_verified: boolean
        session_status: string
        session_error: { code: string; http_status: number | null } | null
      }
    }
    expect(forbiddenEnv.verdict).toBe('failed')
    expect(forbiddenEnv.data.authenticated).toBe(false)
    expect(forbiddenEnv.data.credentials_present).toBe(true)
    expect(forbiddenEnv.data.session_verified).toBe(false)
    expect(forbiddenEnv.data.session_status).toBe('forbidden')
    expect(forbiddenEnv.data.session_error?.code).toBe('FORBIDDEN')
    expect(forbiddenEnv.data.session_error?.http_status).toBe(403)

    // 5. Remote whoami with valid sandbox token -> verified & passed
    writeFileSync(
      join(cfgDir, 'sandbox.env'),
      `AISAAS_CONSOLE_URL=${mockUrl}\nAISAAS_CONSOLE_TOKEN=${VALID_TOKEN}\n`,
      { mode: 0o600 },
    )
    const validRemote = await runCli(['whoami', '--env', 'sandbox', '--remote', '--json'])
    const validEnv = JSON.parse(validRemote.stdout) as {
      ok: boolean
      verdict: string
      data: {
        authenticated: boolean
        credentials_present: boolean
        session_verified: boolean
        session_status: string
        verification_mode: string
        session_error: unknown
        reauth_command: string | null
      }
    }
    expect(validEnv.ok).toBe(true)
    expect(validEnv.verdict).toBe('passed')
    expect(validEnv.data.authenticated).toBe(true)
    expect(validEnv.data.credentials_present).toBe(true)
    expect(validEnv.data.session_verified).toBe(true)
    expect(validEnv.data.session_status).toBe('verified')
    expect(validEnv.data.verification_mode).toBe('remote')
    expect(validEnv.data.session_error).toBeNull()
    expect(validEnv.data.reauth_command).toBeNull()

    // 6. Missing sandbox.env even when prod.env exists -> --env sandbox --remote reports unauthenticated
    rmSync(join(cfgDir, 'sandbox.env'), { force: true })
    writeFileSync(
      join(cfgDir, 'prod.env'),
      `AISAAS_CONSOLE_URL=${mockUrl}\nAISAAS_CONSOLE_TOKEN=${VALID_TOKEN}\n`,
      { mode: 0o600 },
    )
    const missingSandboxRemote = await runCli(['whoami', '--env', 'sandbox', '--remote', '--json'])
    const missingEnv = JSON.parse(missingSandboxRemote.stdout) as {
      verdict: string
      data: {
        authenticated: boolean
        credentials_present: boolean
        session_verified: boolean
        session_status: string
        reauth_command: string | null
        session_error: { code: string } | null
      }
    }
    expect(missingEnv.verdict).toBe('failed')
    expect(missingEnv.data.authenticated).toBe(false)
    expect(missingEnv.data.credentials_present).toBe(false)
    expect(missingEnv.data.session_verified).toBe(false)
    expect(missingEnv.data.session_status).toBe('unauthenticated')
    expect(missingEnv.data.session_error?.code).toBe('AUTH_REQUIRED')
    expect(missingEnv.data.reauth_command).toBe('aisaaskit login --env sandbox')
  })
})
