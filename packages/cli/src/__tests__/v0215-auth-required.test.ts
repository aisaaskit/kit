import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { runCli } from '../index.js'

// v0.2.15: unified AUTH_REQUIRED handling for missing Control Plane credentials.
// Never touches the real ~/.config/aisaas (temp AISAAS_HOME_DIR) and never hits
// the network (fetch is stubbed; missing-credential paths must not call fetch).

const tempDirs: string[] = []
const originalHome = process.env.AISAAS_HOME_DIR
let cwd = ''

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  process.env.AISAAS_HOME_DIR = makeTempDir('aisaas-v0215-home-')
  cwd = makeTempDir('aisaas-v0215-cwd-')
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHome
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function stubFetchNever() {
  const fetchMock = vi.fn(async () => {
    throw new Error('network must not be reached when credentials are missing')
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function stubFetchStatus(status: number) {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ error: 'unauthorized', detail: 'bad token' }), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function expectAuthRequired(res: Awaited<ReturnType<typeof runCli>>, env: string, legacy?: string) {
  const json = JSON.parse(res.stdout)
  const expectedLogin = env === 'production' ? 'aisaaskit login' : `aisaaskit login --env ${env}`
  const expectedWhoami = env === 'production' ? 'aisaaskit whoami' : `aisaaskit whoami --env ${env}`
  const expectedReason =
    env === 'production'
      ? 'Not logged in to AISaaS Console.'
      : `Not logged in to AISaaS Console (${env}).`
  expect(res.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
  expect(json.ok).toBe(false)
  expect(json.status).toBe('blocked')
  expect(json.error.code).toBe('AUTH_REQUIRED')
  expect(json.error.category).toBe('auth')
  expect(json.error.retryable).toBe(false)
  expect(json.error.exit_code).toBe(EXIT_CODES.AWAITING_AUTH)
  expect(json.error.reason).toBe(expectedReason)
  expect(json.error.hint).toContain(expectedLogin)
  expect(json.error.details).toMatchObject({
    ...(legacy ? { legacy_code: legacy } : {}),
    env,
    login_command: expectedLogin,
    whoami_command: expectedWhoami,
  })
  return json
}

describe('v0.2.15 AUTH_REQUIRED for missing Control Plane credentials', () => {
  it('growth audit --env production → AUTH_REQUIRED, no network', async () => {
    const fetchMock = stubFetchNever()
    const res = await runCli(['growth', 'audit', '--env', 'production', '--json'], { cwd })
    expectAuthRequired(res, 'production', 'MISSING_CONSOLE_CREDENTIALS')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('ticket list --project _platform --env production → AUTH_REQUIRED keeps --env local hint', async () => {
    const fetchMock = stubFetchNever()
    const res = await runCli(
      ['ops', 'ticket', 'list', '--project', '_platform', '--env', 'production', '--json'],
      { cwd },
    )
    const json = expectAuthRequired(res, 'production', 'MISSING_CONSOLE_CREDENTIALS')
    expect(json.error.hint).toContain('--env local')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('project list --env sandbox without credentials → AUTH_REQUIRED with --local hint, no network', async () => {
    const fetchMock = stubFetchNever()
    const res = await runCli(['project', 'list', '--env', 'sandbox', '--json'], { cwd })
    const json = expectAuthRequired(res, 'sandbox', 'MISSING_CONSOLE_CREDENTIALS')
    expect(json.error.hint).toContain('--local')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('project logs --project x --env production without credentials → AUTH_REQUIRED with --local/--file hint', async () => {
    const fetchMock = stubFetchNever()
    const res = await runCli(
      ['project', 'logs', '--project', 'demo-app', '--env', 'production', '--dir', cwd, '--json'],
      { cwd },
    )
    const json = expectAuthRequired(res, 'production', 'MISSING_CONSOLE_CREDENTIALS')
    expect(json.error.hint).toContain('--local')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('project freeze without URL → AUTH_REQUIRED', async () => {
    stubFetchNever()
    const res = await runCli(
      ['project', 'freeze', '--project', 'demo-app', '--env', 'sandbox', '--reason', 'test', '--until', '2099-01-01', '--yes', '--json'],
      { cwd },
    )
    expectAuthRequired(res, 'sandbox', 'MISSING_CONSOLE_CREDENTIALS')
  })
})

describe('v0.3.2 real 401/403 map to clean AUTH_TOKEN_EXPIRED / FORBIDDEN without raw JSON', () => {
  it('project list with --url/--token and HTTP 401 → AUTH_TOKEN_EXPIRED + login hint', async () => {
    stubFetchStatus(401)
    const res = await runCli(
      ['project', 'list', '--env', 'sandbox', '--url', 'https://cp.test', '--token', 'tok', '--json'],
      { cwd },
    )
    const json = JSON.parse(res.stdout)
    expect(res.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(json.ok).toBe(false)
    expect(json.error.code).toBe('AUTH_TOKEN_EXPIRED')
    expect(json.error.reason).not.toContain('{"error"')
    expect(json.error.hint).toContain('aisaaskit login --env sandbox')
    expect(json.error.details.whoami_command).toBe('aisaaskit whoami --env sandbox')
  })

  it('ticket list with --url and HTTP 403 → FORBIDDEN (exit 6) + whoami hint', async () => {
    stubFetchStatus(403)
    const res = await runCli(
      [
        'ops',
        'ticket',
        'list',
        '--project',
        '_platform',
        '--env',
        'production',
        '--url',
        'https://cp.test',
        '--token',
        'tok',
        '--json',
      ],
      { cwd },
    )
    const json = JSON.parse(res.stdout)
    expect(res.exitCode).toBe(EXIT_CODES.FORBIDDEN)
    expect(json.ok).toBe(false)
    expect(json.error.code).toBe('FORBIDDEN')
    expect(json.error.hint).toContain('aisaaskit whoami')
  })

  it('growth audit with --url and HTTP 401 → AUTH_TOKEN_EXPIRED + login hint', async () => {
    stubFetchStatus(401)
    const res = await runCli(
      ['growth', 'audit', '--env', 'production', '--url', 'https://cp.test', '--token', 'tok', '--json'],
      { cwd },
    )
    const json = JSON.parse(res.stdout)
    expect(res.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(json.ok).toBe(false)
    expect(json.error.code).toBe('AUTH_TOKEN_EXPIRED')
    expect(json.error.hint).toContain('aisaaskit login')
    expect(json.error.hint).not.toContain('--env production')
  })
})
