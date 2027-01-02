import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES, type AuthMode } from '@aisaaskit/contracts'
import { createCliRuntime, runCli } from '../index.js'

const tempDirs: string[] = []
const originalHome = process.env.AISAAS_HOME_DIR
let cwd = ''

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  process.env.AISAAS_HOME_DIR = makeTempDir('aisaas-v032-home-')
  cwd = makeTempDir('aisaas-v032-cwd-')
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHome
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function stubFetchStatus(status: number, body: Record<string, unknown>) {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('v0.3.2 CommandSpec.auth declarations across owned services', () => {
  const VALID_AUTH_MODES = new Set<AuthMode>(['none', 'optional', 'required'])

  const OWNED_PREFIXES = [
    'project.',
    'console.',
    'growth.',
    'ops.',
    'discover.',
  ]

  it('declares auth ("none" | "optional" | "required") on every owned CommandSpec', () => {
    const { registry } = createCliRuntime({ cwd })
    const allCommands = registry.listAll()
    const ownedCommands = allCommands.filter((cmd) =>
      OWNED_PREFIXES.some((prefix) => cmd.spec.id.startsWith(prefix)),
    )

    expect(ownedCommands.length).toBeGreaterThanOrEqual(86)

    const missingAuth = ownedCommands
      .filter((cmd) => !cmd.spec.auth || !VALID_AUTH_MODES.has(cmd.spec.auth))
      .map((cmd) => cmd.spec.id)
    expect(missingAuth).toEqual([])
  })

  it('classifies auth modes accurately for project, policy, ai, growth, ops, db, env, deploy, qa, discover', () => {
    const { registry } = createCliRuntime({ cwd })
    const byId = new Map(registry.listAll().map((c) => [c.spec.id, c.spec.auth]))

    // project.*
    for (const id of [
      'project.init',
      'project.adopt',
      'project.add',
      'project.build',
      'project.dev',
      'project.inspect',
      'project.verify',
      'project.upgrade',
      'project.list',
      'project.link',
      'project.logs',
      'project.graph.export',
      'project.graph.diff',
      'project.graph.query',
    ]) {
      expect(byId.get(id), id).toBe('optional')
    }
    for (const id of [
      'project.register',
      'project.freeze',
      'project.graph.push',
    ]) {
      expect(byId.get(id), id).toBe('required')
    }

    // console.policy.*
    for (const id of [
      'console.policy.show',
      'console.policy.set',
      'console.policy.sync',
    ]) {
      expect(byId.get(id), id).toBe('required')
    }

    // console.ai.*
    for (const id of [
      'console.ai.gateways.list',
      'console.ai.gateways.set',
      'console.ai.gateways.delete',
      'console.ai.models.list',
      'console.ai.models.set',
      'console.ai.models.delete',
      'console.ai.routing.show',
      'console.ai.routing.set',
      'console.ai.eval.harvest',
    ]) {
      expect(byId.get(id), id).toBe('required')
    }
    for (const id of ['console.ai.eval.run', 'console.ai.eval.compare']) {
      expect(byId.get(id), id).toBe('optional')
    }

    // growth.* & console.{collector,cred}.*
    for (const id of [
      'growth.audit',
      'growth.diagnose',
      'growth.breakdown',
      'growth.funnel',
      'growth.economics',
      'growth.seo',
      'growth.change.log',
      'growth.change.list',
      'growth.experiment.create',
      'growth.experiment.list',
      'growth.experiment.evaluate',
      'growth.experiment.stop',
      'growth.distribution.add',
      'growth.distribution.list',
      'growth.sync.status',
      'growth.sync.run',
      'console.collector.list',
      'console.collector.set',
      'console.collector.delete',
      'console.cred.list',
      'console.cred.set',
      'console.cred.delete',
      'console.cred.check',
      'console.cred.exec',
      'growth.seo.verify',
      'growth.eval',
      'growth.uptime',
      'growth.promote.roi',
    ]) {
      expect(byId.get(id), id).toBe('required')
    }
    for (const id of [
      'growth.indexnow',
      'growth.promote.kit',
      'growth.promote.radar',
      'growth.promote.gap',
    ]) {
      expect(byId.get(id), id).toBe('optional')
    }

    // ops.*
    for (const id of ['ops.ticket.list', 'ops.ticket.show']) {
      expect(byId.get(id), id).toBe('optional')
    }
    for (const id of [
      'ops.ticket.create',
      'ops.ticket.claim',
      'ops.ticket.handoff',
      'ops.ticket.comment',
      'ops.ticket.close',
      'ops.ticket.reopen',
      'ops.ticket.update',
      'ops.memory.search',
      'ops.memory.add',
      'ops.memory.deprecate',
    ]) {
      expect(byId.get(id), id).toBe('required')
    }

    // Wrangler & local/public commands never blocked by Console auth; discover.{wiki,lead,smoke_test,keyword_lock}.* and growth.mail.* call Control Plane APIs
    for (const [id, auth] of byId.entries()) {
      if (
        id.startsWith('discover.wiki.') ||
        id.startsWith('discover.lead.') ||
        (id.startsWith('discover.smoke_test.') && id !== 'discover.smoke_test.verify') ||
        id.startsWith('discover.keyword_lock.') ||
        id.startsWith('growth.mail.')
      ) {
        expect(auth, id).toBe('required')
      } else if (
        id.startsWith('project.db.') ||
        id.startsWith('project.env.') ||
        id.startsWith('project.deploy.') ||
        id.startsWith('project.qa.') ||
        id.startsWith('discover.')
      ) {
        expect(auth, id).toBe('optional')
      }
    }
  })
})

describe('v0.3.2 project list logged-out fail-fast & --local offline mode', () => {
  it('fails fast with AUTH_REQUIRED (exit 4) when logged out without --local', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network must not be called when logged out')
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await runCli(['project', 'list', '--env', 'production', '--json'], { cwd })
    const json = JSON.parse(res.stdout)

    expect(res.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(json.ok).toBe(false)
    expect(json.status).toBe('blocked')
    expect(json.error.code).toBe('AUTH_REQUIRED')
    expect(json.error.category).toBe('auth')
    expect(json.error.details.legacy_code).toBe('MISSING_CONSOLE_CREDENTIALS')
    expect(json.error.hint).toContain('aisaaskit login')
    expect(json.error.hint).not.toContain('--env production')
    expect(json.error.hint).toContain('--local')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('succeeds offline when --local is explicitly passed', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network must not be called in --local mode')
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await runCli(['project', 'list', '--local', '--json'], { cwd })
    const json = JSON.parse(res.stdout)

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(json.ok).toBe(true)
    expect(json.data.source).toBe('local_scan')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('v0.3.2 clean structured HTTP 401/403 error handling (no raw JSON dumps)', () => {
  const RAW_401_PAYLOAD = {
    error: 'invalid_token',
    detail: 'JWT signature mismatch',
    internal_trace: 'trace-secret-should-not-leak',
  }

  const RAW_403_PAYLOAD = {
    error: 'forbidden',
    detail: 'Role viewer lacks write scope',
    internal_trace: 'trace-403-should-not-leak',
  }

  function expectClean401(res: Awaited<ReturnType<typeof runCli>>, env: string) {
    const json = JSON.parse(res.stdout)
    const envSuffix = env === 'production' ? '' : ` (${env})`
    const expectedLogin = env === 'production' ? 'aisaaskit login' : `aisaaskit login --env ${env}`
    expect(res.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(json.ok).toBe(false)
    expect(json.error.code).toBe('AUTH_TOKEN_EXPIRED')
    expect(json.error.category).toBe('auth')
    expect(json.error.reason).toBe(
      `Your AISaaS Console session${envSuffix} has expired or was revoked.`,
    )
    expect(json.error.reason).not.toContain('{')
    expect(json.error.reason).not.toContain('trace-secret-should-not-leak')
    expect(json.error.hint).toContain(expectedLogin)
    if (env === 'production') {
      expect(json.error.hint).not.toContain('--env production')
    }
    expect(json.error.details).toMatchObject({
      env,
      status: 401,
      login_command: expectedLogin,
    })
    expect(json.data).toBeNull()
  }

  function expectClean403(res: Awaited<ReturnType<typeof runCli>>, env: string) {
    const json = JSON.parse(res.stdout)
    const envSuffix = env === 'production' ? '' : ` (${env})`
    const expectedWhoami = env === 'production' ? 'aisaaskit whoami' : `aisaaskit whoami --env ${env}`
    expect(res.exitCode).toBe(EXIT_CODES.FORBIDDEN)
    expect(json.ok).toBe(false)
    expect(json.error.code).toBe('FORBIDDEN')
    expect(json.error.category).toBe('auth')
    expect(json.error.reason).toContain(`Permission denied for AISaaS Console${envSuffix}`)
    expect(json.error.reason).not.toContain('{')
    expect(json.error.reason).not.toContain('trace-403-should-not-leak')
    expect(json.error.hint).toContain(expectedWhoami)
    if (env === 'production') {
      expect(json.error.hint).not.toContain('--env production')
    }
    expect(json.error.hint).toContain('/access')
    expect(json.error.details).toMatchObject({
      env,
      status: 403,
    })
    expect(json.data).toBeNull()
  }

  it('project list returns AUTH_TOKEN_EXPIRED on 401 and FORBIDDEN on 403', async () => {
    stubFetchStatus(401, RAW_401_PAYLOAD)
    const r401 = await runCli(
      ['project', 'list', '--env', 'sandbox', '--url', 'https://cp.test', '--token', 'tok', '--json'],
      { cwd },
    )
    expectClean401(r401, 'sandbox')

    stubFetchStatus(403, RAW_403_PAYLOAD)
    const r403 = await runCli(
      ['project', 'list', '--env', 'sandbox', '--url', 'https://cp.test', '--token', 'tok', '--json'],
      { cwd },
    )
    expectClean403(r403, 'sandbox')
  })

  it('project register returns AUTH_TOKEN_EXPIRED on 401 and FORBIDDEN on 403', async () => {
    stubFetchStatus(401, RAW_401_PAYLOAD)
    const r401 = await runCli(
      [
        'project',
        'register',
        'demo-site',
        '--domain',
        'demo-site.example.com',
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
    expectClean401(r401, 'production')

    stubFetchStatus(403, RAW_403_PAYLOAD)
    const r403 = await runCli(
      [
        'project',
        'register',
        'demo-site',
        '--domain',
        'demo-site.example.com',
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
    expectClean403(r403, 'production')
  })

  it('console policy show separates 401 (AUTH_TOKEN_EXPIRED, exit 4) from 403 (FORBIDDEN, exit 6)', async () => {
    stubFetchStatus(401, RAW_401_PAYLOAD)
    const r401 = await runCli(
      ['console', 'policy', 'show', '--env', 'production', '--url', 'https://cp.test', '--token', 'tok', '--json'],
      { cwd },
    )
    expectClean401(r401, 'production')

    stubFetchStatus(403, RAW_403_PAYLOAD)
    const r403 = await runCli(
      ['console', 'policy', 'show', '--env', 'production', '--url', 'https://cp.test', '--token', 'tok', '--json'],
      { cwd },
    )
    expectClean403(r403, 'production')
  })

  it('growth audit, ops ticket list, and ai gateways list return clean 401/403 errors', async () => {
    stubFetchStatus(401, RAW_401_PAYLOAD)
    const g401 = await runCli(
      ['growth', 'audit', '--env', 'production', '--url', 'https://cp.test', '--token', 'tok', '--json'],
      { cwd },
    )
    expectClean401(g401, 'production')

    stubFetchStatus(403, RAW_403_PAYLOAD)
    const t403 = await runCli(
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
    expectClean403(t403, 'production')

    stubFetchStatus(401, RAW_401_PAYLOAD)
    const ai401 = await runCli(
      ['console', 'ai', 'gateways', 'list', '--env', 'sandbox', '--url', 'https://cp.test', '--token', 'tok', '--json'],
      { cwd },
    )
    expectClean401(ai401, 'sandbox')
  })
})

describe('v0.3.2 project init UX fixes', () => {
  it('returns clean missing-name reason and aisaaskit example hint', async () => {
    const res = await runCli(['project', 'init', '--json'], { cwd })
    const json = JSON.parse(res.stdout)

    expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(json.error.code).toBe('MISSING_APP_NAME')
    expect(json.error.reason).toBe('project init requires a project <name>.')
    expect(json.error.hint).toBe(
      'Example: aisaaskit project init my-tool --template tool-first --dir ./my-tool',
    )
  })

  it('deduplicates files (no duplicate .gitignore) and uses aisaaskit in next_steps and notices', async () => {
    const targetDir = join(cwd, 'clean-demo')
    const res = await runCli(
      ['project', 'init', 'clean-demo', '--template', 'tool-first', '--dir', targetDir, '--json'],
      { cwd },
    )
    const json = JSON.parse(res.stdout)

    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(json.ok).toBe(true)

    const files = json.data.files as string[]
    expect(new Set(files).size).toBe(files.length)
    expect(files.filter((f) => f === '.gitignore')).toHaveLength(1)
    expect(json.data.files_created).toBe(files.length)

    const nextSteps = json.data.next_steps as string[]
    expect(nextSteps.length).toBeGreaterThanOrEqual(2)
    for (const step of nextSteps) {
      expect(step).toMatch(/^aisaaskit /)
      expect(step).not.toMatch(/\baisaas /)
    }

    const notices = json.notices as string[]
    expect(notices.some((n) => n.includes('aisaaskit project deploy plan'))).toBe(true)
    expect(notices.some((n) => /\baisaas (?:project )?deploy plan\b/.test(n))).toBe(false)
  })
})
