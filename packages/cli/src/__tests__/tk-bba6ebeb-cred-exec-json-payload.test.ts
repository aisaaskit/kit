import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { clearVaultCredentialCache, resolveVaultCredentials } from '../core/credential-vault.js'

const tempDirs: string[] = []
const savedEnv: Record<string, string | undefined> = {}
const ENV_KEYS = [
  'AISAAS_HOME_DIR',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_BLOCK_CRED_EXEC',
  'AISAAS_EXECUTION_MODE',
]

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  clearVaultCredentialCache()
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  clearVaultCredentialCache()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('TK-bba6ebeb5760: console cred exec JSON-payload mapping & unresolved-key guard', () => {
  it('maps google_login_oauth_client JSON payload to GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_LOGIN_OAUTH_CLIENT and redacts them', async () => {
    const fakeHome = makeTempDir('aisaas-google-oauth-cred-')
    process.env.AISAAS_HOME_DIR = fakeHome
    process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
    process.env.AISAAS_CONSOLE_TOKEN = 'console_bearer_secret_123'

    const clientId = '1234567890-abcdefg.apps.googleusercontent.com'
    const clientSecret = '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99'

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          count: 1,
          env_vars: {},
          credentials: {
            google_login_oauth_client: {
              cred_key: 'google_login_oauth_client',
              source: 'database',
              status: 'healthy',
              payload: {
                client_id: clientId,
                client_secret: clientSecret,
              },
              env_vars: {},
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const script = [
      'const rawJson = JSON.parse(process.env.GOOGLE_LOGIN_OAUTH_CLIENT || "{}")',
      'console.log("has_id=" + Boolean(process.env.GOOGLE_CLIENT_ID))',
      'console.log("has_secret=" + Boolean(process.env.GOOGLE_CLIENT_SECRET))',
      'console.log("json_matches=" + (rawJson.client_id === process.env.GOOGLE_CLIENT_ID && rawJson.client_secret === process.env.GOOGLE_CLIENT_SECRET))',
      'console.log("leak_id=" + process.env.GOOGLE_CLIENT_ID)',
      'console.log("leak_secret=" + process.env.GOOGLE_CLIENT_SECRET)',
      'console.log("leak_json=" + process.env.GOOGLE_LOGIN_OAUTH_CLIENT)',
    ].join('; ')

    const res = await runCli([
      'console',
      'cred',
      'exec', '--yes',
      '--keys',
      'google_login_oauth_client',
      '--argv',
      JSON.stringify([process.execPath, '-e', script]),
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      data?: {
        ok: boolean
        exit_code: number
        injected_vars: string[]
        stdout: string
      }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.data?.exit_code).toBe(0)
    expect(parsed.data?.injected_vars).toEqual([
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'GOOGLE_LOGIN_OAUTH_CLIENT',
    ])
    const stdout = parsed.data?.stdout ?? ''
    expect(stdout).toContain('has_id=true')
    expect(stdout).toContain('has_secret=true')
    expect(stdout).toContain('json_matches=true')
    expect(stdout).not.toContain(clientId)
    expect(stdout).not.toContain(clientSecret)
    expect(stdout).toContain('leak_id=***REDACTED***')
    expect(stdout).toContain('leak_secret=***REDACTED***')
  })

  it('also maps google_login_oauth_client when stored as a JSON string inside payload.value', async () => {
    const fakeHome = makeTempDir('aisaas-google-oauth-str-')
    process.env.AISAAS_HOME_DIR = fakeHome
    process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
    process.env.AISAAS_CONSOLE_TOKEN = 'console_bearer_secret_123'

    const clientId = '999888777-jsonval.apps.googleusercontent.com'
    const clientSecret = 'GOCSPX-jsonStringSecretValue888'
    const rawJsonValue = JSON.stringify({ client_id: clientId, client_secret: clientSecret })

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          count: 1,
          env_vars: { GOOGLE_LOGIN_OAUTH_CLIENT: rawJsonValue },
          credentials: {
            google_login_oauth_client: {
              cred_key: 'google_login_oauth_client',
              source: 'database',
              status: 'healthy',
              payload: { value: rawJsonValue },
              env_vars: { GOOGLE_LOGIN_OAUTH_CLIENT: rawJsonValue },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const res = await runCli([
      'console',
      'cred',
      'exec', '--yes',
      '--keys',
      'google_login_oauth_client',
      '--argv',
      JSON.stringify([
        process.execPath,
        '-e',
        'console.log(Boolean(process.env.GOOGLE_CLIENT_ID) && Boolean(process.env.GOOGLE_CLIENT_SECRET))',
      ]),
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      data?: { injected_vars: string[]; stdout: string }
    }
    expect(parsed.data?.injected_vars).toEqual([
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'GOOGLE_LOGIN_OAUTH_CLIENT',
    ])
    expect(parsed.data?.stdout.trim()).toBe('true')
  })

  it('maps generic structured JSON-payload credentials when server env_vars is empty', async () => {
    const fakeHome = makeTempDir('aisaas-custom-json-cred-')
    process.env.AISAAS_HOME_DIR = fakeHome
    process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
    process.env.AISAAS_CONSOLE_TOKEN = 'console_bearer_secret_123'

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          count: 1,
          env_vars: {},
          credentials: {
            custom_oauth_app: {
              cred_key: 'custom_oauth_app',
              source: 'database',
              status: 'healthy',
              payload: {
                client_id: 'custom_id_123456',
                client_secret: 'custom_secret_789012',
              },
              env_vars: {},
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const res = await runCli([
      'console',
      'cred',
      'exec', '--yes',
      '--keys',
      'custom_oauth_app',
      '--argv',
      JSON.stringify([
        process.execPath,
        '-e',
        'console.log(Boolean(process.env.CUSTOM_OAUTH_APP_CLIENT_ID) && Boolean(process.env.CUSTOM_OAUTH_APP_CLIENT_SECRET))',
      ]),
      '--json',
    ])

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(res.stdout) as {
      data?: { injected_vars: string[]; stdout: string }
    }
    expect(parsed.data?.injected_vars).toEqual([
      'CUSTOM_OAUTH_APP',
      'CUSTOM_OAUTH_APP_CLIENT_ID',
      'CUSTOM_OAUTH_APP_CLIENT_SECRET',
    ])
    expect(parsed.data?.stdout.trim()).toBe('true')
  })

  it('fails non-zero with CRED_EXEC_UNRESOLVED_KEYS when any requested --keys item resolves to zero injected variables', async () => {
    const fakeHome = makeTempDir('aisaas-unresolved-cred-')
    process.env.AISAAS_HOME_DIR = fakeHome
    process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
    process.env.AISAAS_CONSOLE_TOKEN = 'console_bearer_secret_123'

    // Case 1: Requested key has empty payload & empty env_vars
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          count: 1,
          env_vars: {},
          credentials: {
            empty_cred: {
              cred_key: 'empty_cred',
              source: 'database',
              status: 'healthy',
              payload: {},
              env_vars: {},
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const resEmpty = await runCli([
      'console',
      'cred',
      'exec', '--yes',
      '--keys',
      'empty_cred',
      '--argv',
      JSON.stringify([process.execPath, '-e', 'console.log("should_not_run")']),
      '--json',
    ])

    expect(resEmpty.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
    const parsedEmpty = JSON.parse(resEmpty.stdout) as {
      ok: boolean
      error?: { code?: string }
      data?: { unresolved_keys?: string[]; injected_vars?: string[] }
    }
    expect(parsedEmpty.ok).toBe(false)
    expect(parsedEmpty.error?.code).toBe('CRED_EXEC_UNRESOLVED_KEYS')
    expect(parsedEmpty.data?.unresolved_keys).toEqual(['empty_cred'])
    expect(parsedEmpty.data?.injected_vars).toEqual([])

    // Case 2: Multi-key request where one key resolves and the second is missing from Vault
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          count: 1,
          env_vars: { OPENSEO_API_KEY: 'oseo_secret_val_123' },
          credentials: {
            openseo_api_key: {
              cred_key: 'openseo_api_key',
              source: 'database',
              status: 'healthy',
              payload: { value: 'oseo_secret_val_123' },
              env_vars: { OPENSEO_API_KEY: 'oseo_secret_val_123' },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const resPartial = await runCli([
      'console',
      'cred',
      'exec', '--yes',
      '--keys',
      'openseo_api_key,nonexistent_cred',
      '--argv',
      JSON.stringify([process.execPath, '-e', 'console.log("should_not_run")']),
      '--json',
    ])

    expect(resPartial.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
    const parsedPartial = JSON.parse(resPartial.stdout) as {
      ok: boolean
      error?: { code?: string }
      data?: { unresolved_keys?: string[]; injected_vars?: string[] }
    }
    expect(parsedPartial.ok).toBe(false)
    expect(parsedPartial.error?.code).toBe('CRED_EXEC_UNRESOLVED_KEYS')
    expect(parsedPartial.data?.unresolved_keys).toEqual(['nonexistent_cred'])
  })

  it('enriches resolveVaultCredentials env_vars for google_login_oauth_client JSON payloads', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: true,
          source: 'credential_vault',
          count: 1,
          credentials: {
            google_login_oauth_client: {
              cred_key: 'google_login_oauth_client',
              source: 'database',
              status: 'healthy',
              payload: {
                client_id: 'vault-id-123',
                client_secret: 'vault-secret-456',
              },
              env_vars: {},
            },
          },
          env_vars: {},
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const res = await resolveVaultCredentials({
      keys: ['google_login_oauth_client'],
      env: 'production',
      consoleOpts: { url: 'https://console.aisaaskit.app', token: 'tok-test' },
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    expect(res?.env_vars.GOOGLE_CLIENT_ID).toBe('vault-id-123')
    expect(res?.env_vars.GOOGLE_CLIENT_SECRET).toBe('vault-secret-456')
    expect(res?.env_vars.GOOGLE_LOGIN_OAUTH_CLIENT).toBeTruthy()
  })
})
