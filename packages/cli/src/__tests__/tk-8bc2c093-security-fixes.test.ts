import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { inspectProjectTelemetryReadiness, probeProjectTelemetry } from '../services/project/env/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const TRACKED_ENV_KEYS = [
  'AISAAS_BLOCK_CRED_EXEC',
  'AISAAS_EXECUTION_MODE',
  'AISAAS_HOME_DIR',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'DASHBOARD_API_TOKEN',
] as const

const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const k of TRACKED_ENV_KEYS) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const k of TRACKED_ENV_KEYS) {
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

describe('TK-8bc2c0933845 CLI security & contract fixes', () => {
  it('blocks console cred exec when AISAAS_BLOCK_CRED_EXEC=1 or AISAAS_EXECUTION_MODE=read_only without calling Console API', async () => {
    const fakeHome = makeTempDir('aisaas-cred-block-')
    process.env.AISAAS_HOME_DIR = fakeHome
    process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
    process.env.AISAAS_CONSOLE_TOKEN = 'console_bearer_secret_999'
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    process.env.AISAAS_BLOCK_CRED_EXEC = '1'
    const res1 = await runCli([
      'console',
      'cred',
      'exec',
      '--keys',
      'openseo_api_key',
      '--cmd',
      'echo hi',
      '--yes',
      '--json',
    ])
    expect(res1.exitCode).toBe(EXIT_CODES.FORBIDDEN)
    const env1 = JSON.parse(res1.stdout) as { ok: boolean; error?: { code?: string } }
    expect(env1.ok).toBe(false)
    expect(env1.error?.code).toBe('CRED_EXEC_BLOCKED_READ_ONLY')
    expect(fetchSpy).not.toHaveBeenCalled()

    delete process.env.AISAAS_BLOCK_CRED_EXEC
    process.env.AISAAS_EXECUTION_MODE = 'read_only'
    const res2 = await runCli([
      'console',
      'cred',
      'exec',
      '--keys',
      'openseo_api_key',
      '--cmd',
      'echo hi',
      '--yes',
      '--json',
    ])
    expect(res2.exitCode).toBe(EXIT_CODES.FORBIDDEN)
    const env2 = JSON.parse(res2.stdout) as { ok: boolean; error?: { code?: string } }
    expect(env2.ok).toBe(false)
    expect(env2.error?.code).toBe('CRED_EXEC_BLOCKED_READ_ONLY')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('redacts nested payloads, multiline PEM keys, JSON-escaped values, and base64url encodings in console cred exec output', async () => {
    const fakeHome = makeTempDir('aisaas-cred-redact-')
    process.env.AISAAS_HOME_DIR = fakeHome
    process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
    process.env.AISAAS_CONSOLE_TOKEN = 'console_bearer_secret_999'

    const nestedSecret = 'nested"slash\\secret+value/123'
    const pemKey = [
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'MIIBVQIBADANBgkqhkiG9w0BAQEFAASC',
      'AT8wggE7AgEAAkEAsuperSecretBody9',
      '-----END PRIVATE KEY-----',
    ].join('\n')

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          env_vars: {
            NESTED_SECRET: nestedSecret,
            SIGNING_PEM: pemKey,
          },
          credentials: {
            test_cred: {
              payload: {
                oauth: {
                  refresh_token: 'rt_deep_nested_secret_456',
                },
                keys: ['arr_nested_secret_789'],
              },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const b64UrlNested = Buffer.from(nestedSecret, 'utf8').toString('base64url')
    const jsonEscapedNested = JSON.stringify(nestedSecret).slice(1, -1)
    const jsonEscapedPem = JSON.stringify(pemKey).slice(1, -1)

    const script = [
      `console.log("nested_raw=" + process.env.NESTED_SECRET)`,
      `console.log("nested_json=" + ${JSON.stringify(jsonEscapedNested)})`,
      `console.log("nested_b64url=" + ${JSON.stringify(b64UrlNested)})`,
      `console.log("deep_obj=rt_deep_nested_secret_456")`,
      `console.log("deep_arr=arr_nested_secret_789")`,
      `console.log("pem_raw=" + process.env.SIGNING_PEM)`,
      `console.log("pem_json=" + ${JSON.stringify(jsonEscapedPem)})`,
      `console.log("pem_line=AT8wggE7AgEAAkEAsuperSecretBody9")`,
    ].join('; ')

    const res = await runCli([
      'console',
      'cred',
      'exec',
      '--keys',
      'test_cred',
      '--argv',
      JSON.stringify([process.execPath, '-e', script]),
      '--yes',
      '--json',
    ])
    expect(res.exitCode).toBe(0)
    const env = JSON.parse(res.stdout) as { ok: boolean; data?: { stdout?: string } }
    expect(env.ok).toBe(true)
    const stdout = String(env.data?.stdout ?? '')
    expect(stdout).not.toContain(nestedSecret)
    expect(stdout).not.toContain(jsonEscapedNested)
    expect(stdout).not.toContain(b64UrlNested)
    expect(stdout).not.toContain('rt_deep_nested_secret_456')
    expect(stdout).not.toContain('arr_nested_secret_789')
    expect(stdout).not.toContain('MIIBVQIBADANBgkqhkiG9w0BAQEFAASC')
    expect(stdout).not.toContain('AT8wggE7AgEAAkEAsuperSecretBody9')
    expect(stdout).toContain('***REDACTED***')
  })

  it('forwards explicit --config to inspectProjectTelemetryReadiness and probeProjectTelemetry and recommends --site-url', async () => {
    const dir = makeTempDir('aisaas-env-config-')
    mkdirSync(join(dir, 'worker'), { recursive: true })
    writeFileSync(
      join(dir, 'worker', 'wrangler.custom.jsonc'),
      JSON.stringify({
        name: 'custom-worker',
        vars: {
          PUBLIC_BASE_URL: 'https://custom-site.example.com',
          AISAAS_DASHBOARD_URL: 'https://console.example.com',
        },
      }),
      'utf8',
    )

    const defaultReadiness = inspectProjectTelemetryReadiness(dir, 'production')
    expect(defaultReadiness.wrangler_found).toBe(false)

    const readiness = inspectProjectTelemetryReadiness(dir, 'production', {
      configPath: 'worker/wrangler.custom.jsonc',
    })
    expect(readiness.wrangler_found).toBe(true)

    const fakeHome = makeTempDir('aisaas-env-home-')
    process.env.AISAAS_HOME_DIR = fakeHome
    const probeWithConfig = await probeProjectTelemetry(dir, 'production', {
      configPath: 'worker/wrangler.custom.jsonc',
    })
    expect(probeWithConfig.site_url).toBe('https://custom-site.example.com')

    // Without PUBLIC_BASE_URL, probeProjectTelemetry error must recommend --site-url (not --url)
    const emptyDir = makeTempDir('aisaas-env-empty-')
    const probeRes = await probeProjectTelemetry(emptyDir, 'production')
    expect(probeRes.ok).toBe(false)
    expect(probeRes.error).toContain('--site-url')
    expect(probeRes.error).not.toContain('Pass --url ')
  })

  it('marks blocked redirects in cluster requests as non-retryable (retryable: false) without retrying', async () => {
    const fakeHome = makeTempDir('aisaas-cluster-redir-')
    process.env.AISAAS_HOME_DIR = fakeHome
    process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
    process.env.AISAAS_CONSOLE_TOKEN = 'console_bearer_secret_999'

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new TypeError('fetch failed', { cause: new Error('unexpected redirect') }))

    const res = await runCli(['ops', 'cluster', 'status', '--env', 'production', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
    const env = JSON.parse(res.stdout) as {
      ok: boolean
      error?: { retryable?: boolean; code?: string }
    }
    expect(env.ok).toBe(false)
    expect(env.error?.retryable).toBe(false)
    expect(env.error?.code).toMatch(/^DASHBOARD_(NETWORK_ERROR|REDIRECT_BLOCKED)$/)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})
