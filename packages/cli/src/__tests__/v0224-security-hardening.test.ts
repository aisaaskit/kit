import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { assertSecureConsoleUrl, runCli } from '../index.js'

const tempDirs: string[] = []
const originalHome = process.env.AISAAS_HOME_DIR
let cwd = ''

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  process.env.AISAAS_HOME_DIR = makeTempDir('aisaas-v0224-sec-home-')
  cwd = makeTempDir('aisaas-v0224-sec-cwd-')
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHome
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function stubFetchNever() {
  const fetchMock = vi.fn(async () => {
    throw new Error('network fetch must NEVER be called when URL is insecure or auth token is missing')
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('v0.2.24 security hardening — HTTPS-only console URL enforcement', () => {
  it('assertSecureConsoleUrl allows https:// and loopback http://, rejects remote http:// unless opted in', () => {
    expect(assertSecureConsoleUrl('https://console.aisaaskit.app/')).toBe('https://console.aisaaskit.app')
    expect(assertSecureConsoleUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787')
    expect(assertSecureConsoleUrl('http://localhost:8787')).toBe('http://localhost:8787')
    expect(assertSecureConsoleUrl('http://[::1]:8787')).toBe('http://[::1]:8787')
    expect(assertSecureConsoleUrl('http://dev.localhost:8787')).toBe('http://dev.localhost:8787')

    expect(() => assertSecureConsoleUrl('http://evil.example.com')).toThrow(/insecure http:\/\//i)
    try {
      assertSecureConsoleUrl('http://evil.example.com')
    } catch (err: unknown) {
      const cliErr = err as { code?: string; category?: string; exitCode?: number; hint?: string }
      expect(cliErr.code).toBe('INSECURE_HTTP_URL')
      expect(cliErr.category).toBe('args')
      expect(cliErr.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(cliErr.hint).toContain('https://evil.example.com')
      expect(cliErr.hint).toContain('--allow-insecure-http')
    }

    expect(
      assertSecureConsoleUrl('http://192.168.1.50:8787/', { allowInsecureHttp: true }),
    ).toBe('http://192.168.1.50:8787')
  })

  it('rejects context add --url http://evil.example.com with INSECURE_HTTP_URL while allowing loopback and https', async () => {
    const bad = await runCli(
      ['console', 'profile', 'add', 'evil', '--url', 'http://evil.example.com', '--json'],
      { cwd },
    )
    expect(bad.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const badJson = JSON.parse(bad.stdout)
    expect(badJson.ok).toBe(false)
    expect(badJson.error.code).toBe('INSECURE_HTTP_URL')
    expect(badJson.error.hint).toContain('https://')

    const localOk = await runCli(
      ['console', 'profile', 'add', 'local', '--url', 'http://127.0.0.1:8787', '--json'],
      { cwd },
    )
    expect(localOk.exitCode).toBe(EXIT_CODES.OK)

    const httpsOk = await runCli(
      ['console', 'profile', 'add', 'prod', '--url', 'https://console.aisaaskit.app', '--json'],
      { cwd },
    )
    expect(httpsOk.exitCode).toBe(EXIT_CODES.OK)

    const lanOptIn = await runCli(
      [
        'console',
        'profile',
        'add',
        'lan',
        '--url',
        'http://10.0.0.5:8787',
        '--allow-insecure-http',
        '--json',
      ],
      { cwd },
    )
    expect(lanOptIn.exitCode).toBe(EXIT_CODES.OK)
  })

  it('rejects login --url http://remote.example.com with INSECURE_HTTP_URL before any fetch()', async () => {
    const fetchMock = stubFetchNever()
    const res = await runCli(
      ['login', '--url', 'http://remote.example.com', '--token', 'tok_secret', '--json'],
      { cwd },
    )
    expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const json = JSON.parse(res.stdout)
    expect(json.ok).toBe(false)
    expect(json.error.code).toBe('INSECURE_HTTP_URL')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects workspace list --url http://remote.example.com with INSECURE_HTTP_URL before any fetch()', async () => {
    const fetchMock = stubFetchNever()
    const res = await runCli(
      ['console', 'workspace', 'list', '--url', 'http://remote.example.com', '--token', 'tok_secret', '--json'],
      { cwd },
    )
    expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const json = JSON.parse(res.stdout)
    expect(json.ok).toBe(false)
    expect(json.error.code).toBe('INSECURE_HTTP_URL')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('v0.2.24 security hardening — mandatory pre-flight AUTH_REQUIRED guard on remote /v1/* calls', () => {
  const remoteCommandsWithoutToken: Array<{ name: string; argv: string[] }> = [
    {
      name: 'platform workspace list',
      argv: ['console', 'workspace', 'list', '--url', 'https://console.aisaaskit.app', '--json'],
    },
    {
      name: 'ops.ticket.list',
      argv: ['ops', 'ticket', 'list', '--project', 'demo-app', '--env', 'production', '--url', 'https://console.aisaaskit.app', '--json'],
    },
    {
      name: 'growth audit',
      argv: ['growth', 'audit', '--env', 'production', '--url', 'https://console.aisaaskit.app', '--json'],
    },
    {
      name: 'project.register',
      argv: ['project', 'register', '--project', 'demo-app', '--env', 'sandbox', '--url', 'https://console.aisaaskit.app', '--json'],
    },
    {
      name: 'project.freeze',
      argv: [
        'project',
        'freeze',
        '--project',
        'demo-app',
        '--env',
        'sandbox',
        '--until',
        '2099-01-01',
        '--yes',
        '--url',
        'https://console.aisaaskit.app',
        '--json',
      ],
    },
    {
      name: 'app logs (explicit --url)',
      argv: ['project', 'logs', '--project', 'demo-app', '--env', 'production', '--url', 'https://console.aisaaskit.app', '--json'],
    },
    {
      name: 'project deploy releases (explicit --url)',
      argv: ['project', 'deploy', 'releases', '--project', 'demo-app', '--env', 'production', '--url', 'https://console.aisaaskit.app', '--json'],
    },
    {
      name: 'growth.promote.roi',
      argv: ['growth', 'promote', 'roi', '--project', 'demo-app', '--env', 'production', '--url', 'https://console.aisaaskit.app', '--json'],
    },
    {
      name: 'platform.ai.routing show',
      argv: ['console', 'ai', 'routing', 'show', '--project', 'demo-app', '--env', 'production', '--url', 'https://console.aisaaskit.app', '--json'],
    },
  ]

  for (const tc of remoteCommandsWithoutToken) {
    it(`${tc.name} fails closed with AUTH_REQUIRED without firing fetch() when token is missing`, async () => {
      const fetchMock = stubFetchNever()
      const res = await runCli(tc.argv, { cwd })
      const json = JSON.parse(res.stdout)
      expect(res.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(json.ok).toBe(false)
      expect(json.error.code).toBe('AUTH_REQUIRED')
      expect(fetchMock).not.toHaveBeenCalled()
    })
  }

  it('rejects non-loopback http:// on remote commands BEFORE hitting network even when token is provided', async () => {
    const fetchMock = stubFetchNever()
    const commands = [
      ['ops', 'ticket', 'list', '--project', 'demo-app', '--env', 'production', '--url', 'http://evil.example.com', '--token', 'tok_123', '--json'],
      ['growth', 'audit', '--env', 'production', '--url', 'http://evil.example.com', '--token', 'tok_123', '--json'],
      ['project', 'freeze', '--project', 'demo-app', '--env', 'sandbox', '--until', '2099-01-01', '--yes', '--url', 'http://evil.example.com', '--token', 'tok_123', '--json'],
      ['project', 'deploy', 'releases', '--project', 'demo-app', '--env', 'production', '--url', 'http://evil.example.com', '--token', 'tok_123', '--json'],
      ['console', 'ai', 'routing', 'show', '--project', 'demo-app', '--env', 'production', '--url', 'http://evil.example.com', '--token', 'tok_123', '--json'],
    ]
    for (const argv of commands) {
      const res = await runCli(argv, { cwd })
      const json = JSON.parse(res.stdout)
      expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(json.error.code).toBe('INSECURE_HTTP_URL')
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
