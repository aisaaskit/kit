import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  DEFAULT_SDK_VERSION_POLICY,
  evaluateSdkVersionCompliance,
  EXIT_CODES,
  type SdkVersionPolicy,
} from '@aisaaskit/contracts'
import { CLI_VERSION } from '../core/constants.js'
import { runCli } from '../index.js'
import {
  detectProjectCapabilities,
  isPreV040SemverSpec,
  scanV040BreakingImports,
  tryReportProjectSdkHeartbeat,
} from '../services/project/version-policy.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  delete process.env.AISAAS_VERSION_POLICY_FILE
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

function makePolicy(overrides: {
  cli?: Partial<SdkVersionPolicy['packages']['@aisaaskit/cli']>
  core?: Partial<SdkVersionPolicy['packages']['@aisaaskit/core']>
  kit?: Partial<SdkVersionPolicy['packages']['@aisaaskit/kit']>
}): SdkVersionPolicy {
  return {
    ...DEFAULT_SDK_VERSION_POLICY,
    packages: {
      '@aisaaskit/cli': { ...DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/cli'], ...overrides.cli },
      '@aisaaskit/core': { ...DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'], ...overrides.core },
      '@aisaaskit/kit': { ...DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'], ...overrides.kit },
    },
  }
}

describe('SDK Dual-Line Version Governance (recommended / min_required / blocked_versions / upgrade)', () => {
  it('evaluates up_to_date, warn_recommended, blocked_min_required, blocked_versions, and core/kit skew', () => {
    expect(DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/cli'].min_required).toBe('0.1.0')
    expect(DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].min_required).toBe('0.1.0')
    expect(DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].min_required).toBe('0.1.0')

    const recCli = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/cli'].recommended
    const recCore = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended
    const recKit = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended

    const ok = evaluateSdkVersionCompliance({
      cliVersion: recCli,
      coreDeclared: `^${recCore}`,
      kitDeclared: `^${recKit}`,
      lockCliVersion: recCli,
      lockSdkVersion: recCore,
      policy: DEFAULT_SDK_VERSION_POLICY,
    })
    expect(ok.status).toBe('up_to_date')
    expect(ok.passed).toBe(true)
    expect(ok.warnings).toHaveLength(0)
    expect(ok.violations).toHaveLength(0)

    const behindDefault = evaluateSdkVersionCompliance({
      cliVersion: '0.1.0',
      coreDeclared: '^0.1.0',
      kitDeclared: '^0.1.0',
      policy: DEFAULT_SDK_VERSION_POLICY,
    })
    expect(behindDefault.status).toBe('warn_recommended')
    expect(behindDefault.passed).toBe(true)
    expect(behindDefault.warnings.some((w) => w.includes('@aisaaskit/cli@0.1.0'))).toBe(true)
    expect(behindDefault.warnings.some((w) => w.includes('@aisaaskit/kit@0.1.0'))).toBe(true)

    const warn = evaluateSdkVersionCompliance({
      cliVersion: '0.1.4',
      coreDeclared: '^0.1.0',
      kitDeclared: '^0.1.0',
      policy: makePolicy({
        core: { latest: '0.2.0', recommended: '0.2.0', min_required: '0.1.0' },
        kit: { latest: '0.2.0', recommended: '0.2.0', min_required: '0.1.0' },
      }),
    })
    expect(warn.status).toBe('warn_recommended')
    expect(warn.passed).toBe(true)
    expect(warn.warnings.some((w) => w.includes('@aisaaskit/core@0.1.0'))).toBe(true)

    const blockedMin = evaluateSdkVersionCompliance({
      cliVersion: '0.1.4',
      coreDeclared: '^0.1.0',
      kitDeclared: '^0.1.0',
      policy: makePolicy({
        core: { latest: '0.3.0', recommended: '0.3.0', min_required: '0.2.0' },
      }),
    })
    expect(blockedMin.status).toBe('blocked_min_required')
    expect(blockedMin.passed).toBe(false)
    expect(blockedMin.violations.some((v) => v.includes('below min_required 0.2.0'))).toBe(true)

    const blockedList = evaluateSdkVersionCompliance({
      cliVersion: '0.1.4',
      coreDeclared: '^0.1.0',
      kitDeclared: '^0.1.0',
      policy: makePolicy({
        kit: { blocked_versions: ['0.1.0'] },
      }),
    })
    expect(blockedList.status).toBe('blocked_min_required')
    expect(blockedList.passed).toBe(false)
    expect(blockedList.violations.some((v) => v.includes('blocked_versions'))).toBe(true)

    const majorSkew = evaluateSdkVersionCompliance({
      cliVersion: '0.1.4',
      coreInstalled: '1.0.0',
      kitInstalled: '0.1.0',
      policy: DEFAULT_SDK_VERSION_POLICY,
    })
    expect(majorSkew.passed).toBe(false)
    expect(majorSkew.violations.some((v) => v.includes('major version skew'))).toBe(true)

    const releasedPair = evaluateSdkVersionCompliance({
      cliVersion: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/cli'].recommended,
      coreInstalled: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended,
      kitInstalled: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended,
    })
    expect(releasedPair.status).toBe('up_to_date')

    const minorSkew = evaluateSdkVersionCompliance({
      cliVersion: '0.1.4',
      coreInstalled: '0.2.0',
      kitInstalled: '0.1.0',
      policy: DEFAULT_SDK_VERSION_POLICY,
    })
    expect(minorSkew.passed).toBe(true)
    expect(minorSkew.status).toBe('warn_recommended')
    expect(minorSkew.warnings.some((w) => w.includes('minor version skew'))).toBe(true)
  })

  it('enforces warn_recommended (non-blocking), blocked_min_required (exit 7), and app upgrade --dry-run / --apply', async () => {
    const workDir = makeTempDir('aisaas-ver-gov-')
    const appDir = join(workDir, 'gov-demo')

    const initRes = await runCli(
      ['project', 'init', 'Gov Demo', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: workDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // Pin semver ranges in package.json (simulating a published npm consumer site)
    const pkgPath = join(appDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const recCore = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended
    const recKit = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended
    pkg.dependencies = {
      ...(pkg.dependencies ?? {}),
      '@aisaaskit/core': `^${recCore}`,
      '@aisaaskit/kit': `^${recKit}`,
    }
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

    // 1. Default policy -> up_to_date across doctor, app verify, deploy plan
    const docOk = await runCli(['doctor', '--dir', appDir, '--json'], { cwd: workDir })
    expect(docOk.exitCode).toBe(EXIT_CODES.OK)
    const docOkJson = JSON.parse(docOk.stdout)
    expect(docOkJson.data.sdk_version_status).toBe('up_to_date')
    expect(docOkJson.notices).toHaveLength(0)

    const verifyOk = await runCli(['project', 'verify', '--dir', appDir, '--json'], { cwd: workDir })
    expect(verifyOk.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(verifyOk.stdout).data.sdk_version_status).toBe('up_to_date')

    // 2. Below recommended line -> warn_recommended, does NOT block doctor/verify/deploy plan
    const policyPath = join(appDir, '.aisaas', 'version-policy.json')
    mkdirSync(join(appDir, '.aisaas'), { recursive: true })
    writeFileSync(
      policyPath,
      JSON.stringify(
        makePolicy({
          core: { latest: '0.9.0', recommended: '0.9.0', min_required: '0.1.0' },
          kit: { latest: '0.9.0', recommended: '0.9.0', min_required: '0.1.0' },
        }),
        null,
        2,
      ),
      'utf8',
    )

    const verifyWarn = await runCli(['project', 'verify', '--dir', appDir, '--json'], { cwd: workDir })
    expect(verifyWarn.exitCode).toBe(EXIT_CODES.OK)
    const verifyWarnJson = JSON.parse(verifyWarn.stdout)
    expect(verifyWarnJson.data.sdk_version_status).toBe('warn_recommended')
    expect(verifyWarnJson.notices.length).toBeGreaterThan(0)

    const planWarn = await runCli(['project', 'deploy', 'plan', '--env', 'local', '--dir', appDir, '--json'], {
      cwd: workDir,
    })
    expect(planWarn.exitCode).toBe(EXIT_CODES.OK)
    const planWarnJson = JSON.parse(planWarn.stdout)
    expect(planWarnJson.data.sdk_version_status).toBe('warn_recommended')
    expect(planWarnJson.notices.some((n: string) => n.includes('below recommended'))).toBe(true)

    // 3. Below min_required line -> HARD BLOCK (exit 7, SDK_VERSION_BELOW_MIN_REQUIRED)
    writeFileSync(
      policyPath,
      JSON.stringify(
        makePolicy({
          core: { latest: '0.9.0', recommended: '0.9.0', min_required: '0.9.0' },
          kit: { latest: '0.9.0', recommended: '0.9.0', min_required: '0.9.0' },
        }),
        null,
        2,
      ),
      'utf8',
    )

    const verifyBlocked = await runCli(['project', 'verify', '--dir', appDir, '--json'], {
      cwd: workDir,
    })
    expect(verifyBlocked.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const verifyBlockedJson = JSON.parse(verifyBlocked.stdout)
    expect(verifyBlockedJson.error.code).toBe('SDK_VERSION_BELOW_MIN_REQUIRED')

    const planBlocked = await runCli(
      ['project', 'deploy', 'plan', '--env', 'local', '--dir', appDir, '--json'],
      { cwd: workDir },
    )
    expect(planBlocked.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const planBlockedJson = JSON.parse(planBlocked.stdout)
    expect(planBlockedJson.error.code).toBe('SDK_VERSION_BELOW_MIN_REQUIRED')

    // 4. app upgrade --dry-run previews without mutating files
    const dryUpgrade = await runCli(['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'], {
      cwd: workDir,
    })
    expect(dryUpgrade.exitCode).toBe(EXIT_CODES.OK)
    const dryUpgradeJson = JSON.parse(dryUpgrade.stdout)
    expect(dryUpgradeJson.data.applied).toBe(false)
    expect(dryUpgradeJson.data.target_version).toBe('0.9.0')
    expect(JSON.parse(readFileSync(pkgPath, 'utf8')).dependencies['@aisaaskit/core']).toBe(`^${recCore}`)

    // 5. app upgrade --apply updates package.json & aisaas.lock, unblocking app verify
    const applyUpgrade = await runCli(['project', 'upgrade', '--dir', appDir, '--apply', '--json'], {
      cwd: workDir,
    })
    expect(applyUpgrade.exitCode).toBe(EXIT_CODES.OK)
    const applyUpgradeJson = JSON.parse(applyUpgrade.stdout)
    expect(applyUpgradeJson.data.applied).toBe(true)
    expect(applyUpgradeJson.data.after.passed).toBe(true)

    const updatedPkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    expect(updatedPkg.dependencies['@aisaaskit/core']).toBe('^0.9.0')
    expect(updatedPkg.dependencies['@aisaaskit/kit']).toBe('^0.9.0')
    const lockText = readFileSync(join(appDir, 'aisaas.lock'), 'utf8')
    expect(lockText).toContain('sdk_version: 0.9.0')
    expect(existsSync(join(appDir, 'aisaas.lock'))).toBe(true)

    const verifyAfterUpgrade = await runCli(['project', 'verify', '--dir', appDir, '--json'], {
      cwd: workDir,
    })
    expect(verifyAfterUpgrade.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(verifyAfterUpgrade.stdout).data.sdk_version_status).toBe('up_to_date')
  })

  it('accepts legacy unscoped-kit package aliases in existing local projects without breaking doctor/verify', async () => {
    const workDir = makeTempDir('aisaas-legacy-alias-')
    const appDir = join(workDir, 'legacy-demo')
    const legacyScope = '@' + 'aisaas'

    const initRes = await runCli(
      ['project', 'init', 'Legacy Demo', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: workDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const pkgPath = join(appDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const deps = { ...(pkg.dependencies ?? {}) }
    delete deps['@aisaaskit/core']
    delete deps['@aisaaskit/kit']
    delete deps['@aisaaskit/cli']
    pkg.dependencies = {
      ...deps,
      [`${legacyScope}/core`]: `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended}`,
      [`${legacyScope}/kit`]: `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended}`,
      [`${legacyScope}/cli`]: `^${DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/cli'].recommended}`,
    }
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

    const docRes = await runCli(['doctor', '--dir', appDir, '--json'], { cwd: workDir })
    expect(docRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(docRes.stdout).data.sdk_version_status).toBe('up_to_date')

    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'], { cwd: workDir })
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    const verifyData = JSON.parse(verifyRes.stdout).data
    expect(verifyData.sdk_version_status).toBe('up_to_date')
  })
})

describe('aisaas project sdk-policy show|set|sync-npm|report & non-blocking SDK heartbeats', () => {
  const TEST_TOKEN = 'tok_sdk_policy_test_123'
  let mockServer: Server
  let mockUrl: string
  let remotePolicy: SdkVersionPolicy
  let putCount = 0
  let syncPostCount = 0
  let lastPutBody: { policy: SdkVersionPolicy; note?: string } | null = null
  let lastSyncBody: { promote_recommended?: boolean; note?: string } | null = null
  let heartbeats: Array<{
    projectId: string
    env: string
    body: Record<string, unknown>
  }> = []
  let forceHeartbeat404 = false
  let savedEnv: Record<string, string | undefined> = {}

  const ENV_KEYS = [
    'AISAAS_DASHBOARD_URL',
    'AISAAS_CONTROL_URL',
    'AISAAS_CONTROL_TOKEN',
    'DASHBOARD_API_TOKEN',
    'AISAAS_NPM_REGISTRY_URL',
  ] as const

  beforeAll(async () => {
    remotePolicy = structuredClone(DEFAULT_SDK_VERSION_POLICY)
    mockServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const readJsonBody = (): Promise<Record<string, unknown>> =>
        new Promise((resolveBody) => {
          const chunks: Buffer[] = []
          req.on('data', (c: Buffer) => chunks.push(c))
          req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            resolveBody(raw ? (JSON.parse(raw) as Record<string, unknown>) : {})
          })
        })

      // Mock npm registry dist-tags endpoints
      const npmMatch = /^\/@aisaaskit(?:%2f|\/)(cli|core|kit)$/i.exec(url.pathname)
      if (req.method === 'GET' && npmMatch) {
        const versions: Record<string, string> = {
          cli: '0.9.9',
          core: '0.9.9',
          kit: '0.2.4',
        }
        const ver = versions[npmMatch[1].toLowerCase()] ?? '0.9.9'
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ name: `@aisaaskit/${npmMatch[1]}`, 'dist-tags': { latest: ver } }))
        return
      }

      // Require auth on Dashboard endpoints
      if (req.headers.authorization !== `Bearer ${TEST_TOKEN}`) {
        res.statusCode = 401
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/control/sdk-policy') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, source: 'd1', policy: remotePolicy }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/control/sdk-policy/matrix') {
        const qEnv = url.searchParams.get('env') ?? 'production'
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            ok: true,
            env: qEnv,
            source: 'd1',
            policy: remotePolicy,
            summary: {
              total_sites: 2,
              up_to_date: 1,
              warn_recommended: 1,
              blocked_min_required: 0,
              unreported: 0,
            },
            sites: [
              {
                project_id: 'dtcshield',
                env: qEnv,
                status: 'up_to_date',
                cli_version: CLI_VERSION,
                core_version: null,
                kit_version: null,
                lock_sdk_version: null,
                source: 'cli_report',
                reported_at: '2026-12-20T10:00:00.000Z',
              },
              {
                project_id: 'gov-demo',
                env: qEnv,
                status: 'warn_recommended',
                cli_version: CLI_VERSION,
                core_version: '0.1.0',
                kit_version: '0.1.0',
                lock_sdk_version: '0.1.0',
                source: 'graph_push',
                reported_at: '2026-12-20T10:05:00.000Z',
              },
            ],
            history: [
              {
                id: 'hist-1',
                actor: 'cli',
                note: 'Initial policy',
                updated_at: '2026-12-20T09:00:00.000Z',
              },
            ],
          }),
        )
        return
      }

      if (req.method === 'PUT' && url.pathname === '/v1/control/sdk-policy') {
        void readJsonBody().then((body) => {
          putCount += 1
          lastPutBody = body as { policy: SdkVersionPolicy; note?: string }
          remotePolicy = body.policy as SdkVersionPolicy
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              source: 'd1',
              policy: remotePolicy,
              history_id: `hist-${100 + putCount}`,
            }),
          )
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/control/sdk-policy/sync-npm') {
        void readJsonBody().then((body) => {
          syncPostCount += 1
          lastSyncBody = body as { promote_recommended?: boolean; note?: string }
          const npmLatest = {
            '@aisaaskit/cli': '0.9.9',
            '@aisaaskit/core': '0.9.9',
            '@aisaaskit/kit': '0.2.4',
          }
          remotePolicy = {
            ...remotePolicy,
            updated_at: '2026-12-21T03:30:00.000Z',
            packages: {
              '@aisaaskit/cli': {
                ...remotePolicy.packages['@aisaaskit/cli'],
                latest: '0.9.9',
                ...(body.promote_recommended ? { recommended: '0.9.9' } : {}),
              },
              '@aisaaskit/core': {
                ...remotePolicy.packages['@aisaaskit/core'],
                latest: '0.9.9',
                ...(body.promote_recommended ? { recommended: '0.9.9' } : {}),
              },
              '@aisaaskit/kit': {
                ...remotePolicy.packages['@aisaaskit/kit'],
                latest: '0.2.4',
                ...(body.promote_recommended ? { recommended: '0.2.4' } : {}),
              },
            },
          }
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              changed: true,
              npm_latest: npmLatest,
              policy: remotePolicy,
              history_id: `hist-sync-${syncPostCount}`,
            }),
          )
        })
        return
      }

      const graphMatch = /^\/v1\/projects\/([^/]+)\/environments\/([^/]+)\/graphs$/.exec(
        url.pathname,
      )
      if (req.method === 'POST' && graphMatch) {
        void readJsonBody().then(() => {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true, graph_id: 'graph-test-1' }))
        })
        return
      }

      const hbMatch = /^\/v1\/projects\/([^/]+)\/environments\/([^/]+)\/sdk-heartbeat$/.exec(
        url.pathname,
      )
      if (req.method === 'POST' && hbMatch) {
        if (forceHeartbeat404) {
          res.statusCode = 404
          res.end('not found')
          return
        }
        void readJsonBody().then((body) => {
          const projectId = decodeURIComponent(hbMatch[1])
          const env = decodeURIComponent(hbMatch[2])
          heartbeats.push({ projectId, env, body })
          const compliance = evaluateSdkVersionCompliance({
            cliVersion: String(body.cli_version ?? CLI_VERSION),
            coreInstalled: (body.core_version as string | null) ?? null,
            kitInstalled: (body.kit_version as string | null) ?? null,
            lockCliVersion: (body.lock_cli_version as string | null) ?? null,
            lockSdkVersion: (body.lock_sdk_version as string | null) ?? null,
            policy: remotePolicy,
          })
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              project_id: projectId,
              env,
              compliance,
            }),
          )
        })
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

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    savedEnv = {}
    remotePolicy = structuredClone(DEFAULT_SDK_VERSION_POLICY)
    putCount = 0
    syncPostCount = 0
    lastPutBody = null
    lastSyncBody = null
    heartbeats = []
    forceHeartbeat404 = false
  })

  function configureMockEnv() {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    process.env.AISAAS_DASHBOARD_URL = mockUrl
    process.env.AISAAS_CONTROL_TOKEN = TEST_TOKEN
    process.env.AISAAS_NPM_REGISTRY_URL = mockUrl
  }

  it('app policy show and show --matrix unpack package_lines and render crisp human tables', async () => {
    configureMockEnv()

    const showRes = await runCli(['console', 'policy', 'show', '--json'])
    expect(showRes.exitCode).toBe(EXIT_CODES.OK)
    const showData = JSON.parse(showRes.stdout).data
    expect(showData.matrix).toBe(false)
    expect(showData.source).toBe('d1')
    expect(showData.package_lines).toEqual([
      {
        package: '@aisaaskit/cli',
        latest: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/cli'].latest,
        recommended: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/cli'].recommended,
        min_required: '0.1.0',
        blocked_versions: [],
      },
      {
        package: '@aisaaskit/core',
        latest: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].latest,
        recommended: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended,
        min_required: '0.1.0',
        blocked_versions: [],
      },
      {
        package: '@aisaaskit/kit',
        latest: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].latest,
        recommended: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended,
        min_required: '0.1.0',
        blocked_versions: [],
      },
      {
        package: '@aisaaskit/contracts',
        latest: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/contracts']!.latest,
        recommended: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/contracts']!.recommended,
        min_required: '0.1.0',
        blocked_versions: [],
      },
      {
        package: '@aisaaskit/agent',
        latest: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/agent']!.latest,
        recommended: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/agent']!.recommended,
        min_required: '0.1.0',
        blocked_versions: [],
      },
      {
        package: '@aisaaskit/extractors',
        latest: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/extractors']!.latest,
        recommended: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/extractors']!.recommended,
        min_required: '0.1.0',
        blocked_versions: [],
      },
      {
        package: '@aisaaskit/game-sdk',
        latest: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/game-sdk']!.latest,
        recommended: DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/game-sdk']!.recommended,
        min_required: '0.1.0',
        blocked_versions: [],
      },
    ])

    const matrixRes = await runCli([
      'console',
      'policy',
      'show',
      '--matrix',
      '--env',
      'production',
      '--json',
    ])
    expect(matrixRes.exitCode).toBe(EXIT_CODES.OK)
    const matrixData = JSON.parse(matrixRes.stdout).data
    expect(matrixData.matrix).toBe(true)
    expect(matrixData.summary.total_sites).toBe(2)
    expect(matrixData.sites).toHaveLength(2)
    expect(matrixData.history).toHaveLength(1)

    const humanRes = await runCli(['console', 'policy', 'show', '--matrix', '--env', 'production'])
    expect(humanRes.exitCode).toBe(EXIT_CODES.OK)
    expect(humanRes.stdout).toContain('SDK Package Lines')
    expect(humanRes.stdout).toContain('@aisaaskit/core')
    expect(humanRes.stdout).toContain('Fleet Summary')
    expect(humanRes.stdout).toContain('dtcshield')
    expect(humanRes.stdout).toContain('Policy History')
  })

  it('app policy set enforces --env, validates min_required <= recommended <= latest, supports --dry-run, and clears blocked versions', async () => {
    configureMockEnv()

    const noEnv = await runCli([
      'console',
      'policy',
      'set',
      '--core-latest',
      '0.3.0',
      '--json',
    ])
    expect(noEnv.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(noEnv.stdout).error.code).toBe('MISSING_REQUIRED_ENV')

    // 2. Semver ordering violation: min_required (0.9.0) > recommended
    const badOrder = await runCli([
      'console',
      'policy',
      'set',
      '--env',
      'production',
      '--core-min',
      '0.9.0',
      '--dry-run',
      '--json',
    ])
    expect(badOrder.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badOrder.stdout).error.code).toBe('INVALID_SDK_POLICY_ORDERING')
    expect(putCount).toBe(0)

    // 3. Semver ordering violation: recommended (0.3.0) > latest (0.2.0)
    const badRecOrder = await runCli([
      'console',
      'policy',
      'set',
      '--env',
      'production',
      '--kit-latest',
      '0.2.0',
      '--kit-recommended',
      '0.3.0',
      '--json',
    ])
    expect(badRecOrder.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badRecOrder.stdout).error.code).toBe('INVALID_SDK_POLICY_ORDERING')
    expect(putCount).toBe(0)

    // 4. --dry-run previews merged policy without sending PUT
    const drySet = await runCli([
      'console',
      'policy',
      'set',
      '--env',
      'production',
      '--cli-latest',
      '0.2.5',
      '--cli-recommended',
      '0.2.1',
      '--core-latest',
      '0.3.0',
      '--core-recommended',
      '0.2.0',
      '--core-min',
      '0.1.0',
      '--kit-blocked',
      '0.1.0, 0.1.1',
      '--dry-run',
      '--json',
    ])
    expect(drySet.exitCode).toBe(EXIT_CODES.OK)
    expect(putCount).toBe(0)
    const dryData = JSON.parse(drySet.stdout).data
    expect(dryData.dry_run).toBe(true)
    expect(dryData.proposed_policy.packages['@aisaaskit/core']).toEqual({
      latest: '0.3.0',
      recommended: '0.2.0',
      min_required: '0.1.0',
      blocked_versions: [],
    })
    expect(dryData.proposed_policy.packages['@aisaaskit/kit'].blocked_versions).toEqual([
      '0.1.0',
      '0.1.1',
    ])

    // 5. Live PUT updates policy and records audit note
    const liveSet = await runCli([
      'console',
      'policy',
      'set',
      '--env',
      'production',
      '--core-latest',
      '0.3.0',
      '--core-recommended',
      '0.2.0',
      '--kit-blocked',
      '0.1.0,0.1.1',
      '--note',
      'Promote core 0.2.0 and block buggy kit versions',
      '--json',
    ])
    expect(liveSet.exitCode).toBe(EXIT_CODES.OK)
    expect(putCount).toBe(1)
    expect(lastPutBody?.note).toBe('Promote core 0.2.0 and block buggy kit versions')
    const liveData = JSON.parse(liveSet.stdout).data
    expect(liveData.ok).toBe(true)
    expect(liveData.history_id).toBe('hist-101')
    expect(liveData.policy.packages['@aisaaskit/kit'].blocked_versions).toEqual(['0.1.0', '0.1.1'])

    // 6. Clearing blocked_versions via "none"
    const clearBlocked = await runCli([
      'console',
      'policy',
      'set',
      '--env',
      'production',
      '--kit-blocked',
      'none',
      '--json',
    ])
    expect(clearBlocked.exitCode).toBe(EXIT_CODES.OK)
    expect(
      JSON.parse(clearBlocked.stdout).data.policy.packages['@aisaaskit/kit'].blocked_versions,
    ).toEqual([])

    // 7. Full policy JSON --file update
    const fileDir = makeTempDir('aisaas-policy-file-')
    const policyFile = join(fileDir, 'policy.json')
    writeFileSync(
      policyFile,
      JSON.stringify(
        makePolicy({
          cli: { latest: '0.2.0', recommended: '0.2.0', min_required: '0.1.0' },
          core: { latest: '0.2.0', recommended: '0.2.0', min_required: '0.1.0' },
          kit: { latest: '0.2.4', recommended: '0.2.4', min_required: '0.1.0' },
        }),
        null,
        2,
      ),
      'utf8',
    )
    const fileSet = await runCli([
      'console',
      'policy',
      'set',
      '--env',
      'production',
      '--file',
      policyFile,
      '--note',
      'Apply full policy file',
      '--json',
    ])
    expect(fileSet.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(fileSet.stdout).data.policy.packages['@aisaaskit/cli'].recommended).toBe(
      '0.2.0',
    )
  })

  it('app policy sync supports --dry-run registry preview and live POST --promote-recommended', async () => {
    configureMockEnv()

    const drySync = await runCli([
      'console',
      'policy',
      'sync',
      '--env',
      'production',
      '--promote-recommended',
      '--dry-run',
      '--json',
    ])
    expect(drySync.exitCode).toBe(EXIT_CODES.OK)
    expect(syncPostCount).toBe(0)
    const dryData = JSON.parse(drySync.stdout).data
    expect(dryData.dry_run).toBe(true)
    expect(dryData.changed).toBe(true)
    expect(dryData.npm_latest).toEqual({
      '@aisaaskit/cli': '0.9.9',
      '@aisaaskit/core': '0.9.9',
      '@aisaaskit/kit': '0.2.4',
    })
    expect(dryData.proposed_policy.packages['@aisaaskit/cli'].latest).toBe('0.9.9')
    expect(dryData.proposed_policy.packages['@aisaaskit/core'].recommended).toBe('0.9.9')

    const liveSync = await runCli([
      'console',
      'policy',
      'sync',
      '--env',
      'production',
      '--promote-recommended',
      '--note',
      'Sync npm 0.2.4 release',
      '--json',
    ])
    expect(liveSync.exitCode).toBe(EXIT_CODES.OK)
    expect(syncPostCount).toBe(1)
    expect(lastSyncBody).toEqual({
      promote_recommended: true,
      note: 'Sync npm 0.2.4 release',
    })
    const liveData = JSON.parse(liveSync.stdout).data
    expect(liveData.changed).toBe(true)
    expect(liveData.policy.packages['@aisaaskit/kit'].latest).toBe('0.2.4')
    expect(liveData.package_lines).toHaveLength(3)
  })

  it('app upgrade --report works on @aisaaskit/* sites and legacy repos, and app graph push emits non-blocking auto-heartbeat', async () => {
    configureMockEnv()
    const workDir = makeTempDir('aisaas-sdk-report-')

    // 1. Standard @aisaaskit/* project
    const modernDir = join(workDir, 'modern-site')
    const initRes = await runCli(
      ['project', 'init', 'Modern Site', '--template', 'tool-first', '--dir', modernDir, '--json'],
      { cwd: workDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)
    const modernPkgPath = join(modernDir, 'package.json')
    const modernPkg = JSON.parse(readFileSync(modernPkgPath, 'utf8'))
    const modRecCore = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/core'].recommended
    const modRecKit = DEFAULT_SDK_VERSION_POLICY.packages['@aisaaskit/kit'].recommended
    modernPkg.dependencies = {
      ...(modernPkg.dependencies ?? {}),
      '@aisaaskit/core': `^${modRecCore}`,
      '@aisaaskit/kit': `^${modRecKit}`,
    }
    writeFileSync(modernPkgPath, JSON.stringify(modernPkg, null, 2) + '\n', 'utf8')

    const reportModern = await runCli([
      'project',
      'upgrade',
      '--report',
      '--dir',
      modernDir,
      '--env',
      'production',
      '--json',
    ])
    expect(reportModern.exitCode).toBe(EXIT_CODES.OK)
    const modernData = JSON.parse(reportModern.stdout).data
    expect(modernData.project_id).toBe('modern-site')
    expect(modernData.reported_versions).toMatchObject({
      cli_version: CLI_VERSION,
      core_version: modRecCore,
      kit_version: modRecKit,
      lock_cli_version: CLI_VERSION,
      lock_sdk_version: CLI_VERSION,
      source: 'cli_report',
    })
    expect(modernData.reported_versions.capabilities).toEqual(
      expect.arrayContaining(['analytics', 'billing', 'commerce', 'seo', 'tracking']),
    )
    expect(modernData.compliance.status).toBe('up_to_date')
    expect(heartbeats).toHaveLength(1)
    expect(heartbeats[0].projectId).toBe('modern-site')

    // 2. Legacy pilot/prod repo without @aisaaskit/* or aisaas.lock (resolves project_id from wrangler.toml)
    const legacyDir = join(workDir, 'legacy-repo-folder')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(
      join(legacyDir, 'package.json'),
      JSON.stringify({ name: '@example/dtcshield-web', dependencies: { astro: '^5.0.0' } }),
      'utf8',
    )
    writeFileSync(
      join(legacyDir, 'wrangler.toml'),
      'name = "dtcshield"\ncompatibility_date = "2025-01-01"\n[env.production]\nname = "dtcshield-prod"\n',
      'utf8',
    )

    const reportLegacy = await runCli([
      'project',
      'upgrade',
      '--report',
      '--dir',
      legacyDir,
      '--env',
      'production',
      '--json',
    ])
    expect(reportLegacy.exitCode).toBe(EXIT_CODES.OK)
    const legacyData = JSON.parse(reportLegacy.stdout).data
    expect(legacyData.project_id).toBe('dtcshield')
    expect(legacyData.reported_versions).toEqual({
      cli_version: CLI_VERSION,
      core_version: null,
      kit_version: null,
      lock_cli_version: null,
      lock_sdk_version: null,
      source: 'cli_report',
    })
    expect(legacyData.compliance.passed).toBe(true)
    expect(heartbeats).toHaveLength(2)
    expect(heartbeats[1].projectId).toBe('dtcshield')

    // 3. Auto-heartbeat on `app graph push` (source: 'graph_push')
    const graphPushOk = await runCli([
      'project',
      'graph',
      'push',
      '--dir',
      modernDir,
      '--env',
      'production',
      '--json',
    ])
    expect(graphPushOk.exitCode).toBe(EXIT_CODES.OK)
    expect(heartbeats).toHaveLength(3)
    expect(heartbeats[2].body.source).toBe('graph_push')

    // 4. Auto-heartbeat never fails `app graph push` when /sdk-heartbeat returns 404 or unreachable
    forceHeartbeat404 = true
    const graphPush404 = await runCli([
      'project',
      'graph',
      'push',
      '--dir',
      modernDir,
      '--env',
      'production',
      '--json',
    ])
    expect(graphPush404.exitCode).toBe(EXIT_CODES.OK)

    const deadHb = await tryReportProjectSdkHeartbeat({
      dir: modernDir,
      projectId: 'modern-site',
      env: 'production',
      source: 'deploy',
      url: 'http://127.0.0.1:1',
      token: TEST_TOKEN,
    })
    expect(deadHb.sent).toBe(false)
  })
})

describe('base.doctor --remote live Dashboard diagnostics', () => {
  it('checks dashboard_connectivity and live sdk_version_policy (policy=dashboard), and degrades gracefully on HTTP 503', async () => {
    const workDir = makeTempDir('aisaas-doctor-remote-')
    const appDir = join(workDir, 'remote-doc-app')
    const initRes = await runCli(
      ['project', 'init', 'Remote Doc App', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: workDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    let simulate503 = false
    const seenPaths: string[] = []
    const livePolicy = makePolicy({
      cli: { latest: CLI_VERSION, recommended: '0.1.0', min_required: '0.1.0' },
      core: { latest: '0.2.0', recommended: '0.1.0', min_required: '0.1.0' },
      kit: { latest: '0.2.0', recommended: '0.1.0', min_required: '0.1.0' },
    })

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      seenPaths.push(`${req.method} ${url.pathname}${url.search}`)
      if (simulate503) {
        res.statusCode = 503
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'service unavailable' }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, status: 'healthy' }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/v1/control/sdk-policy') {
        if (req.headers.authorization !== 'Bearer doctor-test-token') {
          res.statusCode = 401
          res.end(JSON.stringify({ error: 'unauthorized' }))
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, source: 'd1', policy: livePolicy }))
        return
      }
      res.statusCode = 404
      res.end()
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port
    const baseUrl = `http://127.0.0.1:${port}`

    const prevDashUrl = process.env.AISAAS_DASHBOARD_URL
    const prevCtrlUrl = process.env.AISAAS_CONTROL_URL
    const prevCtrlToken = process.env.AISAAS_CONTROL_TOKEN
    const prevDashToken = process.env.DASHBOARD_API_TOKEN

    try {
      process.env.AISAAS_DASHBOARD_URL = baseUrl
      delete process.env.AISAAS_CONTROL_URL
      process.env.AISAAS_CONTROL_TOKEN = 'doctor-test-token'
      delete process.env.DASHBOARD_API_TOKEN

      // 1. Offline doctor (no --remote) makes ZERO network calls and preserves offline output
      const offlineRes = await runCli(['doctor', '--dir', appDir, '--json'], { cwd: workDir })
      expect(offlineRes.exitCode).toBe(EXIT_CODES.OK)
      expect(seenPaths).toHaveLength(0)
      const offlineData = JSON.parse(offlineRes.stdout).data as {
        healthy: boolean
        checks: Array<{ name: string; ok: boolean; detail: string }>
      }
      expect(offlineData.healthy).toBe(true)
      expect(offlineData.checks.find((c) => c.name === 'dashboard_connectivity')).toBeUndefined()

      // 2. Remote doctor succeeds with dashboard_connectivity + policy=dashboard
      const remoteOk = await runCli(['doctor', '--dir', appDir, '--remote', '--json'], {
        cwd: workDir,
      })
      expect(remoteOk.exitCode).toBe(EXIT_CODES.OK)
      expect(seenPaths).toContain('GET /health')
      expect(seenPaths).toContain('GET /v1/control/sdk-policy?env=production')

      const okJson = JSON.parse(remoteOk.stdout) as {
        verdict: string
        data: {
          healthy: boolean
          remote: boolean
          policy_source: string
          checks: Array<{ name: string; ok: boolean; detail: string }>
        }
      }
      expect(okJson.verdict).toBe('passed')
      expect(okJson.data.healthy).toBe(true)
      expect(okJson.data.remote).toBe(true)
      expect(okJson.data.policy_source).toBe('dashboard')
      const connOk = okJson.data.checks.find((c) => c.name === 'dashboard_connectivity')
      expect(connOk?.ok).toBe(true)
      expect(connOk?.detail).toContain('HTTP 200')
      expect(connOk?.detail).toContain(baseUrl)
      const sdkOk = okJson.data.checks.find((c) => c.name === 'sdk_version_policy')
      expect(sdkOk?.ok).toBe(true)
      expect(sdkOk?.detail).toContain('policy=dashboard')

      // 3. Remote doctor degrades gracefully when Dashboard returns 503 (falls back to local policy)
      simulate503 = true
      const remote503 = await runCli(['doctor', '--dir', appDir, '--remote', '--json'], {
        cwd: workDir,
      })
      expect(remote503.exitCode).toBe(EXIT_CODES.OK)
      const failJson = JSON.parse(remote503.stdout) as {
        verdict: string
        notices: string[]
        data: {
          healthy: boolean
          policy_source: string
          checks: Array<{ name: string; ok: boolean; detail: string }>
        }
      }
      expect(failJson.verdict).toBe('failed')
      expect(failJson.data.healthy).toBe(false)
      expect(failJson.data.policy_source).toBe('builtin_default')
      const connFail = failJson.data.checks.find((c) => c.name === 'dashboard_connectivity')
      expect(connFail?.ok).toBe(false)
      expect(connFail?.detail).toContain('HTTP 503')
      const sdkFallback = failJson.data.checks.find((c) => c.name === 'sdk_version_policy')
      expect(sdkFallback?.ok).toBe(true)
      expect(sdkFallback?.detail).toContain('policy=builtin_default')
      expect(failJson.notices.some((n) => n.includes('HTTP 503'))).toBe(true)
    } finally {
      if (prevDashUrl === undefined) delete process.env.AISAAS_DASHBOARD_URL
      else process.env.AISAAS_DASHBOARD_URL = prevDashUrl
      if (prevCtrlUrl === undefined) delete process.env.AISAAS_CONTROL_URL
      else process.env.AISAAS_CONTROL_URL = prevCtrlUrl
      if (prevCtrlToken === undefined) delete process.env.AISAAS_CONTROL_TOKEN
      else process.env.AISAAS_CONTROL_TOKEN = prevCtrlToken
      if (prevDashToken === undefined) delete process.env.DASHBOARD_API_TOKEN
      else process.env.DASHBOARD_API_TOKEN = prevDashToken
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('v0.4.1 P0-4 + P1-2: safe 0.3.x -> >=0.4.0 upgrade guard, --migrate codemod, multi-package upgrade & capability detection', () => {
  it('scans all 11 removed v0.3 subpath rules, respects selective @aisaaskit/plugin-game/ads symbols, and ignores comments/strings', () => {
    const dir = makeTempDir('aisaas-v040-scan-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src'), { recursive: true })
    mkdirSync(join(dir, 'shared'), { recursive: true })
    mkdirSync(join(dir, 'tests'), { recursive: true })
    mkdirSync(join(dir, 'scripts'), { recursive: true })

    writeFileSync(
      join(dir, 'server', 'agent.ts'),
      [
        "// import { ignored } from '@aisaaskit/kit/agent'",
        `const docExample = "import { x } from '@aisaaskit/kit/sandbox'"`,
        `import { createAgentLoop } from '@aisaaskit/kit/agent'`,
        `import { createAgentSkillRegistry } from '@aisaaskit/kit/agent-skills'`,
        `import { createCloudflareSandboxAdapter } from '@aisaaskit/kit/sandbox'`,
        `import { createR2WorkspaceFS } from '@aisaaskit/kit/workspace-fs'`,
        `import { createMcpClientsFromEnv } from '@aisaaskit/kit/mcp-client'`,
        `import { createMcpServerHandler } from '@aisaaskit/kit/mcp-server'`,
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(dir, 'tests', 'agent.eval.ts'),
      `import { runEval } from '@aisaaskit/kit/agent-eval'\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'shared', 'contracts.ts'),
      `import { EXIT_CODES } from '@aisaaskit/core/contracts'\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'src', 'game.tsx'),
      [
        `import { createGameBridge } from '@aisaaskit/plugin-game/bridge'`,
        `import type { AdProvider } from '@aisaaskit/plugin-game/types'`,
        `import { generateAdSnippet, type AdSnippetConfig, runAdsLint } from '@aisaaskit/plugin-game/ads'`,
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(dir, 'scripts', 'lint-ads.mjs'),
      `import { runAdsLint } from '@aisaaskit/plugin-game/ads'\n`,
      'utf8',
    )

    const scan = scanV040BreakingImports(dir)
    expect(scan.has_breaking_imports).toBe(true)
    expect(scan.affected_files).toEqual([
      'server/agent.ts',
      'shared/contracts.ts',
      'tests/agent.eval.ts',
      'web/src/game.tsx',
    ])
    expect(scan.affected_files).not.toContain('scripts/lint-ads.mjs')
    expect(scan.rewrites).toHaveLength(11)
    expect(scan.packages_to_add).toEqual([
      '@aisaaskit/agent',
      '@aisaaskit/contracts',
      '@aisaaskit/game-sdk',
    ])
    const mappedPairs = scan.rewrites.map((r) => `${r.from} -> ${r.to}`)
    expect(mappedPairs).toEqual(
      expect.arrayContaining([
        '@aisaaskit/kit/agent -> @aisaaskit/agent',
        '@aisaaskit/kit/agent-eval -> @aisaaskit/agent/eval',
        '@aisaaskit/kit/agent-skills -> @aisaaskit/agent/skills',
        '@aisaaskit/kit/sandbox -> @aisaaskit/agent/sandbox',
        '@aisaaskit/kit/workspace-fs -> @aisaaskit/agent/workspace-fs',
        '@aisaaskit/kit/mcp-client -> @aisaaskit/agent/mcp-client',
        '@aisaaskit/kit/mcp-server -> @aisaaskit/agent/mcp-server',
        '@aisaaskit/core/contracts -> @aisaaskit/contracts',
        '@aisaaskit/plugin-game/bridge -> @aisaaskit/game-sdk/bridge',
        '@aisaaskit/plugin-game/types -> @aisaaskit/game-sdk/types',
        '@aisaaskit/plugin-game/ads -> @aisaaskit/game-sdk/ads',
      ]),
    )
  })

  it('previews breaking migration in --dry-run, safely blocks --apply without --migrate, and migrates + upgrades all installed SDK packages with --apply --migrate', async () => {
    const workDir = makeTempDir('aisaas-v040-upgrade-guard-')
    const appDir = join(workDir, 'legacy-v03-app')
    const initRes = await runCli(
      ['project', 'init', 'Legacy V03', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: workDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // Simulate a v0.3.20 project with removed v0.3 imports + an optional installed @aisaaskit/extractors package
    const pkgPath = join(appDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies: Record<string, string>
    }
    pkg.dependencies['@aisaaskit/core'] = '^0.3.20'
    pkg.dependencies['@aisaaskit/kit'] = '^0.3.20'
    pkg.dependencies['@aisaaskit/extractors'] = '^0.3.20'
    delete pkg.dependencies['@aisaaskit/agent']
    delete pkg.dependencies['@aisaaskit/contracts']
    delete pkg.dependencies['@aisaaskit/game-sdk']
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

    const lockPath = join(appDir, 'aisaas.lock')
    writeFileSync(
      lockPath,
      'lock_version: 1\ntemplate: tool-first\ncli_version: 0.3.20\ncli_api: 2.0.0\nsdk_version: 0.3.20\n',
      'utf8',
    )

    const agentFile = join(appDir, 'server', 'agent.ts')
    writeFileSync(
      agentFile,
      [
        `import { createAgentLoop } from '@aisaaskit/kit/agent'`,
        `import { createCloudflareSandboxAdapter } from '@aisaaskit/kit/sandbox'`,
        `import { EXIT_CODES } from '@aisaaskit/core/contracts'`,
        `export const refs = [createAgentLoop, createCloudflareSandboxAdapter, EXIT_CODES]`,
      ].join('\n') + '\n',
      'utf8',
    )
    const gameAdsFile = join(appDir, 'web', 'src', 'ads.ts')
    writeFileSync(
      gameAdsFile,
      [
        `import { generateAdSnippet, runAdsLint } from '@aisaaskit/plugin-game/ads';`,
        `export const adRefs = [generateAdSnippet, runAdsLint];`,
      ].join('\n') + '\n',
      'utf8',
    )

    const pkgBefore = readFileSync(pkgPath, 'utf8')
    const lockBefore = readFileSync(lockPath, 'utf8')
    const agentBefore = readFileSync(agentFile, 'utf8')
    const adsBefore = readFileSync(gameAdsFile, 'utf8')

    // 1. --dry-run returns breaking_migration summary & notice recommending --apply --migrate (zero disk writes)
    const dryRes = await runCli(
      ['project', 'upgrade', '--dir', appDir, '--target', '0.4.0', '--dry-run', '--json'],
      { cwd: workDir },
    )
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryEnv = JSON.parse(dryRes.stdout)
    expect(dryEnv.data.applied).toBe(false)
    expect(dryEnv.data.breaking_migration).toMatchObject({
      affected_files: ['server/agent.ts', 'web/src/ads.ts'],
      packages_to_add: ['@aisaaskit/agent', '@aisaaskit/contracts', '@aisaaskit/game-sdk'],
    })
    expect(dryEnv.notices.some((n: string) => n.includes('--apply --migrate'))).toBe(true)
    expect(readFileSync(pkgPath, 'utf8')).toBe(pkgBefore)
    expect(readFileSync(lockPath, 'utf8')).toBe(lockBefore)

    // 2. --apply WITHOUT --migrate BLOCKS SAFELY with GATE_FAILED & SDK_BREAKING_MIGRATION_REQUIRED and ZERO mutations
    const blockedRes = await runCli(
      ['project', 'upgrade', '--dir', appDir, '--target', '0.4.0', '--apply', '--json'],
      { cwd: workDir },
    )
    expect(blockedRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const blockedEnv = JSON.parse(blockedRes.stdout)
    expect(blockedEnv.ok).toBe(false)
    expect(blockedEnv.error.code).toBe('SDK_BREAKING_MIGRATION_REQUIRED')
    expect(blockedEnv.error.hint).toBe(
      'Re-run with `aisaaskit project upgrade --apply --migrate --json` to automatically add new v0.4 packages and rewrite removed v0.3 subpath imports.',
    )
    expect(blockedEnv.data.affected_files).toEqual(['server/agent.ts', 'web/src/ads.ts'])
    expect(blockedEnv.data.packages_to_add).toEqual([
      '@aisaaskit/agent',
      '@aisaaskit/contracts',
      '@aisaaskit/game-sdk',
    ])
    expect(readFileSync(pkgPath, 'utf8')).toBe(pkgBefore)
    expect(readFileSync(lockPath, 'utf8')).toBe(lockBefore)
    expect(readFileSync(agentFile, 'utf8')).toBe(agentBefore)
    expect(readFileSync(gameAdsFile, 'utf8')).toBe(adsBefore)

    // 3. Staying within 0.3.x (--target 0.3.30) does NOT trigger v0.4 migration block
    const minorStayRes = await runCli(
      ['project', 'upgrade', '--dir', appDir, '--target', '0.3.30', '--dry-run', '--json'],
      { cwd: workDir },
    )
    expect(minorStayRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(minorStayRes.stdout).data.breaking_migration).toBeUndefined()

    // 4. --apply --migrate rewrites imports, adds required packages, bumps installed @aisaaskit/extractors too, and updates aisaas.lock
    const migrateRes = await runCli(
      ['project', 'upgrade', '--dir', appDir, '--target', '0.4.0', '--apply', '--migrate', '--json'],
      { cwd: workDir },
    )
    expect(migrateRes.exitCode).toBe(EXIT_CODES.OK)
    const migrateEnv = JSON.parse(migrateRes.stdout)
    expect(migrateEnv.data.applied).toBe(true)
    expect(migrateEnv.data.migration_applied).toMatchObject({
      applied: true,
      files_rewritten: ['server/agent.ts', 'web/src/ads.ts'],
      rewrites_count: 4,
      packages_added: [
        { package: '@aisaaskit/agent', version: '^0.4.0' },
        { package: '@aisaaskit/contracts', version: '^0.4.0' },
        { package: '@aisaaskit/game-sdk', version: '^0.4.0' },
      ],
    })

    const nextPkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(nextPkg.dependencies['@aisaaskit/core']).toBe('^0.4.0')
    expect(nextPkg.dependencies['@aisaaskit/kit']).toBe('^0.4.0')
    expect(nextPkg.dependencies['@aisaaskit/extractors']).toBe('^0.4.0')
    expect(nextPkg.dependencies['@aisaaskit/agent']).toBe('^0.4.0')
    expect(nextPkg.dependencies['@aisaaskit/contracts']).toBe('^0.4.0')
    expect(nextPkg.dependencies['@aisaaskit/game-sdk']).toBe('^0.4.0')

    const nextAgent = readFileSync(agentFile, 'utf8')
    expect(nextAgent).toContain("from '@aisaaskit/agent'")
    expect(nextAgent).toContain("from '@aisaaskit/agent/sandbox'")
    expect(nextAgent).toContain("from '@aisaaskit/contracts'")
    expect(nextAgent).not.toContain('@aisaaskit/kit/agent')
    expect(nextAgent).not.toContain('@aisaaskit/core/contracts')

    // Mixed @aisaaskit/plugin-game/ads import split cleanly while preserving runAdsLint on plugin-game/ads
    const nextAds = readFileSync(gameAdsFile, 'utf8')
    expect(nextAds).toContain("import { generateAdSnippet } from '@aisaaskit/game-sdk/ads';")
    expect(nextAds).toContain("import { runAdsLint } from '@aisaaskit/plugin-game/ads';")

    expect(readFileSync(lockPath, 'utf8')).toContain('sdk_version: 0.4.0')
    expect(scanV040BreakingImports(appDir).has_breaking_imports).toBe(false)
  })

  it('upgrades only installed optional workspace packages and never adds unneeded optional packages', async () => {
    const workDir = makeTempDir('aisaas-multi-pkg-upgrade-')
    const appDir = join(workDir, 'multi-pkg')
    const initRes = await runCli(
      ['project', 'init', 'Multi Pkg', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: workDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const pkgPath = join(appDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies: Record<string, string>
    }
    pkg.dependencies['@aisaaskit/core'] = '^0.3.20'
    pkg.dependencies['@aisaaskit/kit'] = '^0.3.20'
    pkg.dependencies['@aisaaskit/agent'] = '^0.3.20'
    pkg.dependencies['@aisaaskit/extractors'] = '^0.3.20'
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

    const res = await runCli(
      ['project', 'upgrade', '--dir', appDir, '--target', '0.4.0', '--apply', '--json'],
      { cwd: workDir },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)

    const nextPkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(nextPkg.dependencies['@aisaaskit/core']).toBe('^0.4.0')
    expect(nextPkg.dependencies['@aisaaskit/kit']).toBe('^0.4.0')
    expect(nextPkg.dependencies['@aisaaskit/agent']).toBe('^0.4.0')
    expect(nextPkg.dependencies['@aisaaskit/extractors']).toBe('^0.4.0')
    expect(nextPkg.dependencies['@aisaaskit/game-sdk']).toBeUndefined()
    expect(nextPkg.dependencies['@aisaaskit/contracts']).toBeUndefined()
  })

  it('detectProjectCapabilities scans server/, shared/, web/src/, src/ and detects v0.4 agent/extractors/game-sdk alongside kit/*', () => {
    const dir = makeTempDir('aisaas-detect-caps-v04-')
    mkdirSync(join(dir, 'server'), { recursive: true })
    mkdirSync(join(dir, 'shared'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src'), { recursive: true })
    mkdirSync(join(dir, 'src'), { recursive: true })

    writeFileSync(
      join(dir, 'server', 'agent.ts'),
      [
        `import { createAgentLoop } from '@aisaaskit/agent'`,
        `import { createAgentSkillRegistry } from '@aisaaskit/agent/skills'`,
        `import { createCloudflareSandboxAdapter } from '@aisaaskit/agent/sandbox'`,
        `import { createR2WorkspaceFS } from '@aisaaskit/agent/workspace-fs'`,
        `import { createMcpClientsFromEnv } from '@aisaaskit/agent/mcp-client'`,
        `import { createMcpServerHandler } from '@aisaaskit/agent/mcp-server'`,
        `import { runEval } from '@aisaaskit/agent/eval'`,
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(dir, 'server', 'extractors.ts'),
      `import { createVideoExtractor } from '@aisaaskit/extractors/video'\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'shared', 'tracking.ts'),
      `import { defineTracking } from '@aisaaskit/kit/tracking'\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'src', 'game.tsx'),
      `import { createGameBridge } from '@aisaaskit/game-sdk/bridge'\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'src', 'seo.ts'),
      `import { buildPageHeadMeta } from '@aisaaskit/kit/seo'\n`,
      'utf8',
    )

    expect(detectProjectCapabilities(dir)).toEqual([
      'agent',
      'agent-eval',
      'agent-skills',
      'extractors',
      'game-sdk',
      'mcp-client',
      'mcp-server',
      'sandbox',
      'seo',
      'tracking',
      'workspace-fs',
    ])
  })

  it('v0.4.2 P0-4 + P1-4: detects & splits root-barrel removed symbols, multiline/comment-interleaved/regex-preceded/non-named/legacy-alias imports across worker/, root files, .jsx and .astro', async () => {
    const workDir = makeTempDir('aisaas-v042-root-barrel-')
    const appDir = join(workDir, 'root-barrel-app')
    const initRes = await runCli(
      ['project', 'init', 'Root Barrel App', '--template', 'tool-first', '--dir', appDir, '--json'],
      { cwd: workDir },
    )
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // Already bumped package.json to ^0.4.0 (mixed deps + devDeps) to prove scanner is NOT bypassed!
    const pkgPath = join(appDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies: Record<string, string>
      devDependencies?: Record<string, string>
    }
    pkg.dependencies['@aisaaskit/core'] = '^0.4.0'
    pkg.dependencies['@aisaaskit/kit'] = '^0.4.0'
    pkg.devDependencies = {
      ...(pkg.devDependencies ?? {}),
      '@aisaaskit/core': '^0.3.20',
      '@aisaaskit/kit': '^0.3.20',
    }
    delete pkg.dependencies['@aisaaskit/agent']
    delete pkg.dependencies['@aisaaskit/contracts']
    delete pkg.dependencies['@aisaaskit/game-sdk']
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

    mkdirSync(join(appDir, 'worker'), { recursive: true })
    mkdirSync(join(appDir, 'web', 'src', 'pages'), { recursive: true })
    mkdirSync(join(appDir, 'scripts'), { recursive: true })

    // 1. Root-barrel splits + regex literal with backtick & /* before real imports + re-export
    const serverFile = join(appDir, 'server', 'barrel-usage.ts')
    writeFileSync(
      serverFile,
      [
        'const trickyRegex = /`|\\/\\*/g;',
        `import { createAgentLoop as startLoop, type AgentSession, agentSkills, createCommerce, type CommerceConfig } from '@aisaaskit/kit';`,
        `import { EXIT_CODES as CODES, type CliEnvelope, AppGraphSchema } from '@aisaaskit/core';`,
        `export { LoopLogEntrySchema } from '@aisaas/core';`,
        `import { createMcpServerHandler }`,
        `  from '@aisaas/kit/mcp-server';`,
        `export const dyn = () => import(`,
        `  /* @vite-ignore */`,
        `  '@aisaas/kit/sandbox'`,
        `);`,
        `export const refs = [trickyRegex, startLoop, agentSkills, createCommerce, CODES, AppGraphSchema, createMcpServerHandler];`,
      ].join('\n') + '\n',
      'utf8',
    )

    // 2. Root-level source file (`worker.ts`) with legacy alias + non-named ads dynamic import
    const rootWorkerFile = join(appDir, 'worker.ts')
    writeFileSync(
      rootWorkerFile,
      [
        `import { EXIT_CODES } from '@aisaas/core/contracts'`,
        `export const loadAds = () => import('@aisaaskit/plugin-game/ads')`,
        `export const c = EXIT_CODES`,
      ].join('\n') + '\n',
      'utf8',
    )

    // 3. `worker/` directory with non-named require + root plugin-game namespace import
    const workerDirFile = join(appDir, 'worker', 'entry.ts')
    writeFileSync(
      workerDirFile,
      [
        `import * as gameSdk from '@aisaaskit/plugin-game'`,
        `import * as adsMod from '@aisaaskit/plugin-game/ads'`,
        `const reqAds = require(/* comment */ '@aisaaskit/plugin-game/ads')`,
        `export const x = [gameSdk.GameBridge, adsMod.generateAdSnippet, reqAds]`,
      ].join('\n') + '\n',
      'utf8',
    )

    // 4. `.jsx` and `.astro` files (including HTML comment in `.astro` that must be ignored)
    const jsxFile = join(appDir, 'web', 'src', 'Widget.jsx')
    writeFileSync(
      jsxFile,
      [
        `import { GameBridge, executeGameCommand } from '@aisaaskit/plugin-game'`,
        `export const Widget = () => [GameBridge, executeGameCommand]`,
      ].join('\n') + '\n',
      'utf8',
    )
    const astroFile = join(appDir, 'web', 'src', 'pages', 'play.astro')
    writeFileSync(
      astroFile,
      [
        '---',
        `import { createGameBridge } from '@aisaaskit/plugin-game/bridge'`,
        '---',
        `<!-- import { ignored } from '@aisaaskit/kit/agent' -->`,
        '<div>{String(Boolean(createGameBridge))}</div>',
      ].join('\n') + '\n',
      'utf8',
    )

    // 5. Plugin-only namespace usage should NOT be falsely flagged
    const safePluginScript = join(appDir, 'scripts', 'build-game.ts')
    writeFileSync(
      safePluginScript,
      [
        `import * as pluginGame from '@aisaaskit/plugin-game'`,
        `import * as pluginAds from '@aisaaskit/plugin-game/ads'`,
        `export const run = () => [pluginGame.executeGameCommand, pluginAds.runAdsLint]`,
      ].join('\n') + '\n',
      'utf8',
    )

    // Scan catches all 5 affected files and skips safePluginScript
    const scan = scanV040BreakingImports(appDir)
    expect(scan.has_breaking_imports).toBe(true)
    expect(scan.affected_files).toEqual([
      'server/barrel-usage.ts',
      'web/src/pages/play.astro',
      'web/src/Widget.jsx',
      'worker.ts',
      'worker/entry.ts',
    ])
    expect(scan.affected_files).not.toContain('scripts/build-game.ts')
    expect(scan.packages_to_add).toEqual([
      '@aisaaskit/agent',
      '@aisaaskit/contracts',
      '@aisaaskit/game-sdk',
    ])

    // Even though package.json already had ^0.4.0 in dependencies, `--apply` without `--migrate` MUST block!
    const blocked = await runCli(
      ['project', 'upgrade', '--dir', appDir, '--target', '0.4.1', '--apply', '--json'],
      { cwd: workDir },
    )
    expect(blocked.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(blocked.stdout).error.code).toBe('SDK_BREAKING_MIGRATION_REQUIRED')

    // `--apply --migrate` rewrites all 5 files, adds required packages, and bumps BOTH deps & devDeps
    const migrated = await runCli(
      ['project', 'upgrade', '--dir', appDir, '--target', '0.4.1', '--apply', '--migrate', '--json'],
      { cwd: workDir },
    )
    expect(migrated.exitCode).toBe(EXIT_CODES.OK)

    const nextServer = readFileSync(serverFile, 'utf8')
    expect(nextServer).toContain(
      `import { createAgentLoop as startLoop, type AgentSession, skills as agentSkills } from '@aisaaskit/agent';`,
    )
    expect(nextServer).toContain(
      `import { createCommerce, type CommerceConfig } from '@aisaaskit/kit';`,
    )
    expect(nextServer).toContain(
      `import { EXIT_CODES as CODES, type CliEnvelope } from '@aisaaskit/contracts';`,
    )
    expect(nextServer).toContain(`import { AppGraphSchema } from '@aisaaskit/core';`)
    expect(nextServer).toContain(`export { LoopLogEntrySchema } from '@aisaaskit/contracts';`)
    expect(nextServer).toContain(`from '@aisaaskit/agent/mcp-server';`)
    // Inline /* @vite-ignore */ comment preserved in multiline dynamic import
    expect(nextServer).toContain('/* @vite-ignore */')
    expect(nextServer).toContain(`'@aisaaskit/agent/sandbox'`)

    const nextRootWorker = readFileSync(rootWorkerFile, 'utf8')
    expect(nextRootWorker).toContain(`from '@aisaaskit/contracts'`)
    expect(nextRootWorker).toContain(`import('@aisaaskit/game-sdk/ads')`)

    const nextWorkerDir = readFileSync(workerDirFile, 'utf8')
    expect(nextWorkerDir).toContain(`import * as gameSdk from '@aisaaskit/game-sdk'`)
    expect(nextWorkerDir).toContain(`import * as adsMod from '@aisaaskit/game-sdk/ads'`)
    expect(nextWorkerDir).toContain(`require(/* comment */ '@aisaaskit/game-sdk/ads')`)

    const nextJsx = readFileSync(jsxFile, 'utf8')
    expect(nextJsx).toContain(`import { GameBridge } from '@aisaaskit/game-sdk'`)
    expect(nextJsx).toContain(`import { executeGameCommand } from '@aisaaskit/plugin-game'`)

    const nextAstro = readFileSync(astroFile, 'utf8')
    expect(nextAstro).toContain(`from '@aisaaskit/game-sdk/bridge'`)
    expect(nextAstro).toContain(`<!-- import { ignored } from '@aisaaskit/kit/agent' -->`)

    // BOTH dependencies and devDependencies were upgraded to ^0.4.1, and new packages added
    const nextPkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(nextPkg.dependencies['@aisaaskit/core']).toBe('^0.4.1')
    expect(nextPkg.dependencies['@aisaaskit/kit']).toBe('^0.4.1')
    expect(nextPkg.devDependencies['@aisaaskit/core']).toBe('^0.4.1')
    expect(nextPkg.devDependencies['@aisaaskit/kit']).toBe('^0.4.1')
    expect(nextPkg.dependencies['@aisaaskit/agent']).toBe('^0.4.1')
    expect(nextPkg.dependencies['@aisaaskit/contracts']).toBe('^0.4.1')
    expect(nextPkg.dependencies['@aisaaskit/game-sdk']).toBe('^0.4.1')

    // Re-scanning after migration reports zero breaking imports
    expect(scanV040BreakingImports(appDir).has_breaking_imports).toBe(false)
  })

  it('v0.4.2 P2: evaluates compound ranges in isPreV040SemverSpec and scans worker/, root files, .astro while stripping comments in detectProjectCapabilities', () => {
    expect(isPreV040SemverSpec('>=0.3.0 <0.4.0')).toBe(true)
    expect(isPreV040SemverSpec('^0.3.44 || ^0.3.45')).toBe(true)
    expect(isPreV040SemverSpec('0.3.x')).toBe(true)
    expect(isPreV040SemverSpec('~0.3.44')).toBe(true)
    expect(isPreV040SemverSpec('0.4.0-rc.1')).toBe(false)
    expect(isPreV040SemverSpec('^0.3.44 || ^0.4.1')).toBe(false)
    expect(isPreV040SemverSpec('^0.4.0')).toBe(false)
    expect(isPreV040SemverSpec('workspace:*')).toBe(false)

    const dir = makeTempDir('aisaas-detect-caps-v042-')
    mkdirSync(join(dir, 'worker'), { recursive: true })
    mkdirSync(join(dir, 'web', 'src'), { recursive: true })
    writeFileSync(
      join(dir, 'worker', 'main.ts'),
      [
        "// import { ignored } from '@aisaaskit/kit/billing'",
        "/* import { ignored2 } from '@aisaaskit/agent/sandbox' */",
        `import { createVideoExtractor } from '@aisaaskit/extractors/video'`,
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(dir, 'index.ts'),
      `import { createAgentLoop } from '@aisaaskit/agent'\n`,
      'utf8',
    )
    writeFileSync(
      join(dir, 'web', 'src', 'index.astro'),
      [
        '---',
        `import { createGameBridge } from '@aisaaskit/game-sdk/bridge'`,
        '---',
        `<!-- import { ignored3 } from '@aisaaskit/kit/credits' -->`,
      ].join('\n') + '\n',
      'utf8',
    )

    expect(detectProjectCapabilities(dir)).toEqual(['agent', 'extractors', 'game-sdk'])
  })
})
