import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  auditCfWorkersEdgeCompatibility,
  auditDualLineVersionConsistency,
  auditPackageArchitectureBoundaries,
  evaluatePlatformEvolutionExperiment,
  type MetaGateReport,
  type MetaNextReport,
  type PlatformEvalSnapshot,
} from '../services/ops/meta.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('`aisaaskit meta next` & `aisaaskit meta gate` platform self-evolution CLI', () => {
  it('runs `aisaaskit meta next --offline --json` cleanly with zero network calls and returns Top 3 proposals', async () => {
    const res = await runCli(['ops', 'meta', 'next', '--offline', '--dir', REPO_ROOT, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(true)
    expect(env.command_id).toBe('ops.meta.next')

    const data = env.data as MetaNextReport
    expect(data.stage).toBe('M0_FRICTION_TRIAGE')
    expect(data.mode).toBe('local_offline')
    expect(data.entry_skill).toBe('aisaaskit-platform-evolve')
    expect(data.signals.local.skills_total).toBe(14)
    expect(data.signals.local.skills_invalid).toBe(0)
    expect(data.signals.local.edge_compat_violations).toBe(0)
    expect(data.signals.local.version_mismatches).toBe(0)
    expect(data.proposals.length).toBeGreaterThanOrEqual(1)
    expect(data.proposals.length).toBeLessThanOrEqual(3)

    const humanRes = await runCli(['ops', 'meta', 'next', '--offline', '--dir', REPO_ROOT])
    expect(humanRes.exitCode).toBe(EXIT_CODES.OK)
    expect(humanRes.stdout).toContain('AISaaS Meta Next · M0 Friction Triage')
    expect(humanRes.stdout).toContain('TOP PLATFORM EVOLUTION PROPOSALS')
  })

  it('aggregates live Console breakers, failed/stale crons, in_review clusters, and locks into prioritized Top 3 proposals', async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')

      if (url.pathname === '/v1/control/cluster/breakers') {
        res.end(
          JSON.stringify({
            ok: true,
            breakers: [
              { project_id: 'alpha', state: 'open', tripped: true, consecutive_failures: 3 },
              { project_id: 'beta', state: 'closed', tripped: false, consecutive_failures: 0 },
            ],
          }),
        )
        return
      }

      if (url.pathname === '/v1/control/cron/jobs') {
        res.end(
          JSON.stringify({
            ok: true,
            jobs: [
              { job_name: 'site:alpha:credits', last_status: 'failed', is_stale: false },
              { job_name: 'site:beta:rollup', last_status: 'ok', is_stale: true },
            ],
          }),
        )
        return
      }

      if (url.pathname === '/v1/control/tickets') {
        res.end(
          JSON.stringify({
            ok: true,
            tickets: [
              {
                id: 'TK-1',
                project_id: 'alpha',
                category: 'billing',
                title: '[Awaiting Host Deploy] Fix billing webhook',
              },
              {
                id: 'TK-2',
                project_id: 'beta',
                category: 'billing',
                title: 'Credits grant drift on renewal',
              },
            ],
          }),
        )
        return
      }

      if (url.pathname === '/v1/control/locks') {
        res.end(
          JSON.stringify({
            ok: true,
            locks: [{ lock_key: 'deploy:alpha:production', holder: 'runner-01' }],
          }),
        )
        return
      }

      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const res = await runCli([
        'ops', 'meta',
        'next',
        '--env',
        'production',
        '--dir',
        REPO_ROOT,
        '--url',
        baseUrl,
        '--token',
        'tok-meta-test',
        '--allow-insecure-http',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as MetaNextReport
      expect(data.mode).toBe('console_connected')
      expect(data.signals.remote_errors).toEqual([])
      expect(data.signals.breakers.tripped).toBe(1)
      expect(data.signals.breakers.projects).toEqual(['alpha'])
      expect(data.signals.crons.failed).toBe(1)
      expect(data.signals.crons.stale).toBe(1)
      expect(data.signals.tickets.in_review_count).toBe(2)
      expect(data.signals.tickets.awaiting_host_deploy_count).toBe(1)
      expect(data.signals.locks.active).toBe(1)

      expect(data.proposals).toHaveLength(3)
      expect(data.proposals[0]?.priority).toBe('P0')
      expect(data.proposals.some((p) => p.id === 'tripped_repo_breakers' && p.channel === 'daemon_console')).toBe(true)
      expect(data.proposals.some((p) => p.id === 'cron_health_degraded')).toBe(true)
    } finally {
      server.close()
    }
  })

  it('passes `aisaaskit meta gate --dir <monorepo> --json` on clean repo and catches CF Workers edge & version redlines', async () => {
    const res = await runCli(['ops', 'meta', 'gate', '--dir', REPO_ROOT, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    expect(env.ok).toBe(true)
    expect(env.verdict).toBe('passed')
    const data = env.data as MetaGateReport
    expect(data.healthy).toBe(true)
    expect(data.checks.map((c) => c.name)).toEqual([
      'skills_hygiene',
      'cf_workers_edge_compat',
      'dual_line_version_consistency',
      'package_architecture_boundaries',
    ])
    expect(data.checks.every((c) => c.ok)).toBe(true)

    const humanRes = await runCli(['ops', 'meta', 'gate', '--dir', REPO_ROOT])
    expect(humanRes.exitCode).toBe(EXIT_CODES.OK)
    expect(humanRes.stdout).toContain('AISaaS Meta Gate')
    expect(humanRes.stdout).toContain('PASS')

    // Synthetic repo with forbidden `redirect: 'error'` and version drift
    const badRepo = makeTempDir('aisaas-meta-bad-')
    mkdirSync(join(badRepo, 'packages', 'kit', 'src'), { recursive: true })
    mkdirSync(join(badRepo, 'packages', 'agent', 'src'), { recursive: true })
    mkdirSync(join(badRepo, 'packages', 'cli', 'src', 'core'), { recursive: true })
    mkdirSync(join(badRepo, 'packages', 'contracts', 'src'), { recursive: true })
    mkdirSync(join(badRepo, 'plugins', 'patrol'), { recursive: true })
    writeFileSync(
      join(badRepo, 'packages', 'kit', 'src', 'bad-fetch.ts'),
      `export async function bad() { return fetch('https://example.com', { redirect: 'error' }) }\n`,
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'agent', 'src', 'bad-agent-fetch.ts'),
      `export async function bad2() { return fetch('https://example.com', { redirect: 'error' }) }\n`,
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'cli', 'src', 'core', 'constants.ts'),
      `export const CLI_VERSION = '0.4.99'\n`,
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'cli', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/cli', version: '0.4.0' }),
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'plugins', 'patrol', 'plugin.json'),
      JSON.stringify({ id: 'aisaaskit-plugin-patrol', version: '0.3.44' }),
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'contracts', 'src', 'version-policy.ts'),
      `export const DEFAULT_SDK_VERSION_POLICY = { packages: { '@aisaaskit/cli': { latest: '0.4.0', recommended: '0.4.0' }, '@aisaaskit/core': { latest: '0.4.0', recommended: '0.4.0' }, '@aisaaskit/kit': { latest: '0.4.0', recommended: '0.4.0' } } }\n`,
      'utf8',
    )

    const edgeAudit = auditCfWorkersEdgeCompatibility(badRepo)
    expect(edgeAudit.ok).toBe(false)
    expect(edgeAudit.violations.map((v) => v.file)).toEqual([
      'packages/kit/src/bad-fetch.ts',
      'packages/agent/src/bad-agent-fetch.ts',
    ])

    const verAudit = auditDualLineVersionConsistency(badRepo)
    expect(verAudit.ok).toBe(false)
    expect(verAudit.mismatches.length).toBeGreaterThanOrEqual(2)
    expect(verAudit.mismatches.some((m) => m.includes('plugins/patrol/plugin.json'))).toBe(true)
  })

  it('exposes `OPS SUB-RESOURCES` and `ops meta` in top-level `--help --all` and `schema --json`', async () => {
    const compactHelp = await runCli([])
    expect(compactHelp.exitCode).toBe(EXIT_CODES.OK)
    expect(compactHelp.stdout).toContain('aisaaskit --help --all')
    expect(compactHelp.stdout).toContain('meta')

    const allHelp = await runCli(['--help', '--all'])
    expect(allHelp.exitCode).toBe(EXIT_CODES.OK)
    expect(allHelp.stdout).toContain('OPS SUB-RESOURCES')
    expect(allHelp.stdout).toContain('Platform Evolution (M0-M4):')
    expect(allHelp.stdout).toContain('aisaaskit ops meta next')
    expect(allHelp.stdout).toContain('aisaaskit ops meta gate')
    expect(allHelp.stdout).toMatch(/^\s{2}ops meta\s+2\s+/m)

    const schemaMeta = await runCli(['schema', 'ops meta', '--json'])
    expect(schemaMeta.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(schemaMeta.stdout).data as {
      level: string
      service: string
      resource: string
      commands: Array<{ id: string }>
    }
    expect(data.level).toBe('resource')
    expect(data.service).toBe('ops')
    expect(data.resource).toBe('ops meta')
    expect(data.commands.map((c) => c.id)).toEqual(['ops.meta.gate', 'ops.meta.next'])
  })

  it('B07: explicit invalid --dir never falls back to monorepo root; inapplicable audits report ok=false/skipped; missing publishable package.json fails; plugin-dependent skills_hygiene is inconclusive', async () => {
    const emptyDir = makeTempDir('aisaas-meta-empty-')
    const missingDir = join(emptyDir, 'does-not-exist')

    // 1. Explicit non-existent --dir must fail with exit 2 (not silently audit REPO_ROOT)
    const missingGate = await runCli(['ops', 'meta', 'gate', '--dir', missingDir, '--json'])
    expect(missingGate.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(missingGate.stdout) as { error: { code: string } }).error.code).toBe(
      'INVALID_PLATFORM_REPO_ROOT',
    )

    // 2. Explicit --dir missing packages/cli or skills must fail with exit 2
    const invalidDirGate = await runCli(['ops', 'meta', 'gate', '--dir', emptyDir, '--json'])
    expect(invalidDirGate.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(invalidDirGate.stdout) as { error: { code: string } }).error.code).toBe(
      'INVALID_PLATFORM_REPO_ROOT',
    )

    const invalidDirNext = await runCli(['ops', 'meta', 'next', '--offline', '--dir', emptyDir, '--json'])
    expect(invalidDirNext.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(invalidDirNext.stdout) as { error: { code: string } }).error.code).toBe(
      'INVALID_PLATFORM_REPO_ROOT',
    )

    // 3. Inapplicable edge & version audits return ok: false, status: 'skipped'
    const emptyEdge = auditCfWorkersEdgeCompatibility(emptyDir)
    expect(emptyEdge.applicable).toBe(false)
    expect(emptyEdge.ok).toBe(false)
    expect(emptyEdge.status).toBe('skipped')

    const emptyVer = auditDualLineVersionConsistency(emptyDir)
    expect(emptyVer.applicable).toBe(false)
    expect(emptyVer.ok).toBe(false)
    expect(emptyVer.status).toBe('skipped')

    const emptyBoundary = auditPackageArchitectureBoundaries(emptyDir)
    expect(emptyBoundary.applicable).toBe(false)
    expect(emptyBoundary.ok).toBe(false)
    expect(emptyBoundary.status).toBe('skipped')

    // 4. Dual-line version audit fails when any PUBLISHABLE_PACKAGE_JSONS file is missing (no silent continue)
    const partialVerRepo = makeTempDir('aisaas-meta-partial-ver-')
    mkdirSync(join(partialVerRepo, 'packages', 'cli', 'src', 'core'), { recursive: true })
    mkdirSync(join(partialVerRepo, 'packages', 'contracts', 'src'), { recursive: true })
    writeFileSync(
      join(partialVerRepo, 'packages', 'cli', 'src', 'core', 'constants.ts'),
      `export const CLI_VERSION = '0.4.0'\n`,
      'utf8',
    )
    writeFileSync(
      join(partialVerRepo, 'packages', 'contracts', 'src', 'version-policy.ts'),
      `export const DEFAULT_SDK_VERSION_POLICY = { packages: { '@aisaaskit/cli': { latest: '0.4.0', recommended: '0.4.0' }, '@aisaaskit/core': { latest: '0.4.0', recommended: '0.4.0' }, '@aisaaskit/kit': { latest: '0.4.0', recommended: '0.4.0' } } }\n`,
      'utf8',
    )
    writeFileSync(
      join(partialVerRepo, 'packages', 'cli', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/cli', version: '0.4.0' }),
      'utf8',
    )
    const partialVer = auditDualLineVersionConsistency(partialVerRepo)
    expect(partialVer.applicable).toBe(true)
    expect(partialVer.ok).toBe(false)
    expect(partialVer.status).toBe('failed')
    expect(partialVer.mismatches.some((m) => m.includes('packages/core/package.json'))).toBe(true)

    // 4b. Package architecture boundaries audit catches core/kit/plugin/sandbox-runner boundary leaks
    expect(auditPackageArchitectureBoundaries(REPO_ROOT)).toMatchObject({
      applicable: true,
      status: 'passed',
      ok: true,
      violations: [],
    })
    const badBoundaryRepo = makeTempDir('aisaas-meta-bad-boundary-')
    mkdirSync(join(badBoundaryRepo, 'packages', 'core', 'src', 'contracts'), { recursive: true })
    mkdirSync(join(badBoundaryRepo, 'packages', 'kit'), { recursive: true })
    mkdirSync(join(badBoundaryRepo, 'packages', 'sandbox-runner'), { recursive: true })
    mkdirSync(join(badBoundaryRepo, 'plugins', 'patrol'), { recursive: true })
    writeFileSync(
      join(badBoundaryRepo, 'packages', 'core', 'package.json'),
      JSON.stringify({
        name: '@aisaaskit/core',
        exports: { '.': './dist/index.js', './contracts': './dist/contracts/index.js' },
        dependencies: { '@aisaaskit/contracts': 'workspace:*' },
      }),
      'utf8',
    )
    writeFileSync(
      join(badBoundaryRepo, 'packages', 'kit', 'package.json'),
      JSON.stringify({
        name: '@aisaaskit/kit',
        exports: { '.': './dist/index.js', './agent': './dist/agent.js', './mcp-server': './dist/mcp-server.js' },
        optionalDependencies: { '@aisaaskit/contracts': 'workspace:*' },
      }),
      'utf8',
    )
    mkdirSync(join(badBoundaryRepo, 'packages', 'game-sdk', 'src'), { recursive: true })
    writeFileSync(
      join(badBoundaryRepo, 'packages', 'game-sdk', 'package.json'),
      JSON.stringify({
        name: '@aisaaskit/game-sdk',
        dependencies: { zod: '^3.24.2', '@aisaaskit/core': 'workspace:*' },
      }),
      'utf8',
    )
    writeFileSync(
      join(badBoundaryRepo, 'packages', 'game-sdk', 'src', 'bad.ts'),
      `import { readFileSync } from 'node:fs'\nexport const x = readFileSync\n`,
      'utf8',
    )
    writeFileSync(
      join(badBoundaryRepo, 'plugins', 'patrol', 'package.json'),
      JSON.stringify({
        name: '@aisaaskit/plugin-patrol',
        exports: { '.': './dist/index.js', './bridge': './dist/bridge.js' },
        dependencies: { '@aisaaskit/kit': 'workspace:*', '@aisaaskit/agent': 'workspace:*' },
      }),
      'utf8',
    )
    const badBoundary = auditPackageArchitectureBoundaries(badBoundaryRepo)
    expect(badBoundary.applicable).toBe(true)
    expect(badBoundary.ok).toBe(false)
    expect(badBoundary.status).toBe('failed')
    expect(badBoundary.violations.some((v) => v.includes('forbidden export "./contracts"'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('forbidden dependency "@aisaaskit/contracts"'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('packages/core/src/contracts'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('forbidden export "./agent"'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('forbidden export "./mcp-server"'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('forbidden export "./bridge"'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('forbidden dependency "@aisaaskit/kit"'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('forbidden dependency "@aisaaskit/agent"'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('packages/sandbox-runner'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('packages/kit/package.json: forbidden dependency "@aisaaskit/contracts"'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('packages/game-sdk/package.json: forbidden runtime dependencies'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('forbidden node:* import'))).toBe(true)
    expect(badBoundary.violations.some((v) => v.includes('services/sandbox-runner/package.json'))).toBe(true)

    // 4c. Synthetic aligned 11-package monorepo passes auditDualLineVersionConsistency cleanly
    const goodVerRepo = makeTempDir('aisaas-meta-good-ver-')
    mkdirSync(join(goodVerRepo, 'packages', 'cli', 'src', 'core'), { recursive: true })
    mkdirSync(join(goodVerRepo, 'packages', 'contracts', 'src'), { recursive: true })
    writeFileSync(
      join(goodVerRepo, 'packages', 'cli', 'src', 'core', 'constants.ts'),
      `export const CLI_VERSION = '0.4.0'\n`,
      'utf8',
    )
    writeFileSync(
      join(goodVerRepo, 'packages', 'contracts', 'src', 'version-policy.ts'),
      `export const DEFAULT_SDK_VERSION_POLICY = { packages: { '@aisaaskit/cli': { latest: '0.4.0', recommended: '0.4.0' }, '@aisaaskit/core': { latest: '0.4.0', recommended: '0.4.0' }, '@aisaaskit/kit': { latest: '0.4.0', recommended: '0.4.0' } } }\n`,
      'utf8',
    )
    for (const rel of [
      'packages/core/package.json',
      'packages/contracts/package.json',
      'packages/kit/package.json',
      'packages/agent/package.json',
      'packages/game-sdk/package.json',
      'packages/extractors/package.json',
      'packages/cli/package.json',
      'packages/aisaaskit/package.json',
      'packages/create-aisaaskit/package.json',
      'services/sandbox-runner/package.json',
      'plugins/patrol/package.json',
    ]) {
      const abs = join(goodVerRepo, rel)
      mkdirSync(resolve(abs, '..'), { recursive: true })
      writeFileSync(abs, JSON.stringify({ name: rel, version: '0.4.0' }), 'utf8')
    }
    for (const rel of [
      'plugins/patrol/plugin.json',
    ]) {
      const abs = join(goodVerRepo, rel)
      mkdirSync(resolve(abs, '..'), { recursive: true })
      writeFileSync(abs, JSON.stringify({ id: rel, version: '0.4.0' }), 'utf8')
    }
    mkdirSync(join(goodVerRepo, 'plugins', 'patrol', 'src'), { recursive: true })
    writeFileSync(
      join(goodVerRepo, 'plugins', 'patrol', 'src', 'dashboard-http-client.ts'),
      `export const DAEMON_USER_AGENT = 'aisaaskit-patrol-daemon/0.4.0'\n`,
      'utf8',
    )
    mkdirSync(join(goodVerRepo, 'templates', 'tool-first'), { recursive: true })
    mkdirSync(join(goodVerRepo, 'templates', 'game-portal'), { recursive: true })
    writeFileSync(
      join(goodVerRepo, 'templates', 'tool-first', 'package.json'),
      JSON.stringify({
        name: 'tool-first',
        dependencies: {
          '@aisaaskit/core': '^0.4.0',
          '@aisaaskit/kit': '^0.4.0',
          '@aisaaskit/agent': '^0.4.0',
          '@aisaaskit/extractors': '^0.4.0',
        },
      }),
      'utf8',
    )
    writeFileSync(
      join(goodVerRepo, 'templates', 'game-portal', 'package.json'),
      JSON.stringify({
        name: 'game-portal',
        dependencies: {
          '@aisaaskit/core': '^0.4.0',
          '@aisaaskit/kit': '^0.4.0',
          '@aisaaskit/game-sdk': '^0.4.0',
          '@aisaaskit/contracts': '^0.4.0',
        },
      }),
      'utf8',
    )
    expect(auditDualLineVersionConsistency(goodVerRepo)).toMatchObject({
      applicable: true,
      status: 'passed',
      ok: true,
      expected_version: '0.4.0',
      mismatches: [],
    })

    // 5. meta gate marks skills_hygiene check as status='inconclusive', ok=false when plugin_dependent > 0
    const noPluginsRepo = makeTempDir('aisaas-meta-noplugins-')
    mkdirSync(join(noPluginsRepo, 'packages', 'cli'), { recursive: true })
    const { cpSync, readFileSync } = await import('node:fs')
    cpSync(join(REPO_ROOT, 'skills'), join(noPluginsRepo, 'skills'), { recursive: true })
    const evolveMdPath = join(noPluginsRepo, 'skills', 'aisaaskit-platform-evolve', 'SKILL.md')
    writeFileSync(
      evolveMdPath,
      `${readFileSync(evolveMdPath, 'utf8').trimEnd()}\n- Patrol check: \`aisaaskit ops patrol status --json\`\n`,
      'utf8',
    )
    const gateRes = await runCli(['ops', 'meta', 'gate', '--dir', noPluginsRepo, '--json'], { cwd: noPluginsRepo })
    expect(gateRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const gateEnv = JSON.parse(gateRes.stdout) as {
      verdict: string
      data: MetaGateReport
    }
    expect(gateEnv.verdict).toBe('inconclusive')
    const skillsCheck = gateEnv.data.checks.find((c) => c.name === 'skills_hygiene')
    expect(skillsCheck?.status).toBe('inconclusive')
    expect(skillsCheck?.ok).toBe(false)
  })

  it('P1-4: closes meta.ts guard blind spots (patrol manifests, all template SDK deps, kit->agent, contracts->kit/agent/cli, sandbox-runner runtime deps, extractors node:*, tsconfig test exclude & leaked dist/__tests__)', () => {
    // 1. Version audit catches patrol plugin.json drift + drifted template deps beyond core/kit
    const verDriftRepo = makeTempDir('aisaas-meta-p14-ver-')
    mkdirSync(join(verDriftRepo, 'packages', 'cli', 'src', 'core'), { recursive: true })
    mkdirSync(join(verDriftRepo, 'packages', 'contracts', 'src'), { recursive: true })
    writeFileSync(
      join(verDriftRepo, 'packages', 'cli', 'src', 'core', 'constants.ts'),
      `export const CLI_VERSION = '0.4.0'\n`,
      'utf8',
    )
    writeFileSync(
      join(verDriftRepo, 'packages', 'contracts', 'src', 'version-policy.ts'),
      `export const DEFAULT_SDK_VERSION_POLICY = { packages: { '@aisaaskit/cli': { latest: '0.4.0', recommended: '0.4.0' }, '@aisaaskit/core': { latest: '0.4.0', recommended: '0.4.0' }, '@aisaaskit/kit': { latest: '0.4.0', recommended: '0.4.0' } } }\n`,
      'utf8',
    )
    for (const rel of [
      'packages/core/package.json',
      'packages/contracts/package.json',
      'packages/kit/package.json',
      'packages/agent/package.json',
      'packages/game-sdk/package.json',
      'packages/extractors/package.json',
      'packages/cli/package.json',
      'packages/aisaaskit/package.json',
      'packages/create-aisaaskit/package.json',
      'services/sandbox-runner/package.json',
      'plugins/patrol/package.json',
    ]) {
      const abs = join(verDriftRepo, rel)
      mkdirSync(resolve(abs, '..'), { recursive: true })
      writeFileSync(abs, JSON.stringify({ name: rel, version: '0.4.0' }), 'utf8')
    }
    mkdirSync(join(verDriftRepo, 'plugins', 'patrol'), { recursive: true })
    writeFileSync(
      join(verDriftRepo, 'plugins', 'patrol', 'plugin.json'),
      JSON.stringify({ plugin_id: 'aisaaskit-plugin-patrol', version: '2.1.0' }),
      'utf8',
    )
    mkdirSync(join(verDriftRepo, 'templates', 'tool-first'), { recursive: true })
    mkdirSync(join(verDriftRepo, 'templates', 'game-portal'), { recursive: true })
    writeFileSync(
      join(verDriftRepo, 'templates', 'tool-first', 'package.json'),
      JSON.stringify({
        name: 'tool-first',
        dependencies: {
          '@aisaaskit/core': '^0.4.0',
          '@aisaaskit/kit': '^0.4.0',
          '@aisaaskit/agent': '^0.3.9',
          '@aisaaskit/extractors': '^0.3.8',
        },
      }),
      'utf8',
    )
    writeFileSync(
      join(verDriftRepo, 'templates', 'game-portal', 'package.json'),
      JSON.stringify({
        name: 'game-portal',
        dependencies: {
          '@aisaaskit/core': '^0.4.0',
          '@aisaaskit/kit': '^0.4.0',
          '@aisaaskit/game-sdk': '^0.3.7',
          '@aisaaskit/contracts': '^0.3.6',
        },
      }),
      'utf8',
    )

    const verDrift = auditDualLineVersionConsistency(verDriftRepo)
    expect(verDrift.ok).toBe(false)
    expect(verDrift.mismatches.some((m) => m.includes('plugins/patrol/plugin.json'))).toBe(true)
    expect(
      verDrift.mismatches.some((m) => m.includes('templates/tool-first/package.json: @aisaaskit/agent')),
    ).toBe(true)
    expect(
      verDrift.mismatches.some((m) =>
        m.includes('templates/tool-first/package.json: @aisaaskit/extractors'),
      ),
    ).toBe(true)
    expect(
      verDrift.mismatches.some((m) =>
        m.includes('templates/game-portal/package.json: @aisaaskit/game-sdk'),
      ),
    ).toBe(true)
    expect(
      verDrift.mismatches.some((m) =>
        m.includes('templates/game-portal/package.json: @aisaaskit/contracts'),
      ),
    ).toBe(true)

    // 2. Clean synthetic repo passes all expanded architecture boundary & dist hygiene checks
    const cleanRepo = makeTempDir('aisaas-meta-p14-clean-')
    const buildableDirs = [
      'packages/core',
      'packages/contracts',
      'packages/kit',
      'packages/agent',
      'packages/game-sdk',
      'packages/extractors',
      'packages/cli',
      'services/sandbox-runner',
      'plugins/patrol',
    ]
    for (const dir of buildableDirs) {
      mkdirSync(join(cleanRepo, dir, 'src'), { recursive: true })
      mkdirSync(join(cleanRepo, dir, 'dist'), { recursive: true })
      if (dir === 'packages/cli') {
        writeFileSync(join(cleanRepo, dir, 'tsconfig.json'), JSON.stringify({ include: ['src'] }), 'utf8')
        writeFileSync(
          join(cleanRepo, dir, 'tsconfig.build.json'),
          JSON.stringify({ extends: './tsconfig.json', exclude: ['src/**/__tests__/**', 'src/**/*.test.ts'] }),
          'utf8',
        )
      } else {
        writeFileSync(
          join(cleanRepo, dir, 'tsconfig.json'),
          JSON.stringify({ include: ['src'], exclude: ['src/**/__tests__/**', 'src/**/*.test.ts'] }),
          'utf8',
        )
      }
    }
    writeFileSync(
      join(cleanRepo, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/core', exports: { '.': './dist/index.js' }, dependencies: { zod: '^3.24.2' } }),
      'utf8',
    )
    writeFileSync(
      join(cleanRepo, 'packages', 'contracts', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/contracts', dependencies: { '@aisaaskit/core': 'workspace:*', zod: '^3.24.2' } }),
      'utf8',
    )
    writeFileSync(
      join(cleanRepo, 'packages', 'kit', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/kit', exports: { '.': './dist/index.js' }, dependencies: { '@aisaaskit/core': 'workspace:*', zod: '^3.24.2' } }),
      'utf8',
    )
    writeFileSync(
      join(cleanRepo, 'packages', 'game-sdk', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/game-sdk', dependencies: { zod: '^3.24.2' } }),
      'utf8',
    )
    writeFileSync(
      join(cleanRepo, 'packages', 'extractors', 'src', 'safe.ts'),
      `// import { readFileSync } from 'node:fs'\nexport const ok = true\n`,
      'utf8',
    )
    // devDependencies on @aisaaskit/agent & @aisaaskit/kit are allowed for sandbox-runner E2E tests
    writeFileSync(
      join(cleanRepo, 'services', 'sandbox-runner', 'package.json'),
      JSON.stringify({
        name: '@aisaaskit/sandbox-runner',
        devDependencies: { '@aisaaskit/agent': 'workspace:*', '@aisaaskit/kit': 'workspace:*' },
      }),
      'utf8',
    )
    const cleanAudit = auditPackageArchitectureBoundaries(cleanRepo)
    expect(cleanAudit).toEqual({
      applicable: true,
      status: 'passed',
      ok: true,
      violations: [],
    })

    // 3. Bad synthetic repo catches every new P1-4 boundary and dist hygiene violation
    const badRepo = makeTempDir('aisaas-meta-p14-bad-')
    mkdirSync(join(badRepo, 'packages', 'core'), { recursive: true })
    mkdirSync(join(badRepo, 'packages', 'contracts'), { recursive: true })
    mkdirSync(join(badRepo, 'packages', 'kit'), { recursive: true })
    mkdirSync(join(badRepo, 'packages', 'game-sdk'), { recursive: true })
    mkdirSync(join(badRepo, 'packages', 'extractors', 'src'), { recursive: true })
    mkdirSync(join(badRepo, 'services', 'sandbox-runner', 'dist', '__tests__'), { recursive: true })
    mkdirSync(join(badRepo, 'plugins', 'patrol'), { recursive: true })
    mkdirSync(join(badRepo, 'plugins', 'game'), { recursive: true })

    writeFileSync(
      join(badRepo, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/core', exports: { '.': './dist/index.js' }, dependencies: { zod: '^3.24.2' } }),
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'game-sdk', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/game-sdk', dependencies: { zod: '^3.24.2' } }),
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'kit', 'package.json'),
      JSON.stringify({
        name: '@aisaaskit/kit',
        exports: { '.': './dist/index.js' },
        dependencies: { '@aisaaskit/agent': 'workspace:*' },
      }),
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'contracts', 'package.json'),
      JSON.stringify({
        name: '@aisaaskit/contracts',
        dependencies: {
          '@aisaaskit/kit': 'workspace:*',
          '@aisaaskit/agent': 'workspace:*',
          '@aisaaskit/cli': 'workspace:*',
        },
      }),
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'services', 'sandbox-runner', 'package.json'),
      JSON.stringify({
        name: '@aisaaskit/sandbox-runner',
        dependencies: {
          '@aisaaskit/contracts': 'workspace:*',
          '@aisaaskit/kit': 'workspace:*',
          '@aisaaskit/agent': 'workspace:*',
        },
      }),
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'extractors', 'src', 'leak.ts'),
      `import { readFileSync } from 'node:fs'\nexport const leak = readFileSync\n`,
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'extractors', 'tsconfig.json'),
      JSON.stringify({ include: ['src'] }),
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'plugins', 'patrol', 'tsconfig.json'),
      JSON.stringify({ include: ['src'], exclude: ['dist'] }),
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'services', 'sandbox-runner', 'dist', '__tests__', 'sandbox-runner.test.js'),
      `export {}\n`,
      'utf8',
    )
    mkdirSync(join(badRepo, 'plugins', 'patrol', 'plugins', 'patrol'), { recursive: true })
    mkdirSync(join(badRepo, 'packages', 'cli', 'src', 'services', 'platform'), { recursive: true })
    mkdirSync(join(badRepo, 'packages', 'cli', 'src', 'core'), { recursive: true })
    mkdirSync(join(badRepo, 'packages', 'cli', 'src', 'services', 'project'), { recursive: true })
    writeFileSync(
      join(badRepo, 'packages', 'cli', 'src', 'core', 'leak.ts'),
      `import { x } from '../services/project/cycle-a.js'\nexport const y = x\n`,
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'cli', 'src', 'services', 'project', 'cycle-a.ts'),
      `import { b } from './cycle-b.js'\nexport const x = b\nexport function reg(registry: { register: (...args: unknown[]) => void }) { registry.register({}, () => {}, { service: 'console' }) }\n`,
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'packages', 'cli', 'src', 'services', 'project', 'cycle-b.ts'),
      `import { x } from './cycle-a.js'\nexport const b = x\n`,
      'utf8',
    )

    const badAudit = auditPackageArchitectureBoundaries(badRepo)
    expect(badAudit.applicable).toBe(true)
    expect(badAudit.ok).toBe(false)
    expect(badAudit.status).toBe('failed')
    expect(
      badAudit.violations.some((v) =>
        v.includes('packages/kit/package.json: forbidden dependency "@aisaaskit/agent"'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('packages/contracts/package.json: forbidden dependency "@aisaaskit/kit"'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('packages/contracts/package.json: forbidden dependency "@aisaaskit/agent"'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('packages/contracts/package.json: forbidden dependency "@aisaaskit/cli"'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('services/sandbox-runner/package.json: forbidden runtime dependency "@aisaaskit/contracts"'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('services/sandbox-runner/package.json: forbidden runtime dependency "@aisaaskit/kit"'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('services/sandbox-runner/package.json: forbidden runtime dependency "@aisaaskit/agent"'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('packages/extractors/src/leak.ts: forbidden node:* import'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('packages/extractors/tsconfig.json: missing test exclusion'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('plugins/patrol/tsconfig.json: missing test exclusion'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('plugins/game: forbidden legacy plugin directory'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('plugins/patrol/plugins: forbidden legacy nested plugin directory'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('services/sandbox-runner/dist/__tests__: leaked test artifacts directory'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('packages/cli/src/services/platform: forbidden legacy umbrella directory'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('packages/cli/src/core/leak.ts: forbidden core -> services dependency'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('packages/cli/src: circular dependency detected across'),
      ),
    ).toBe(true)
    expect(
      badAudit.violations.some((v) =>
        v.includes('mislocated command registration for service "console" inside services/project/'),
      ),
    ).toBe(true)
  })

  it('P1-7 & P2-1: catches DAEMON_USER_AGENT drift/absence, missing build tsconfig or partial __tests__/*.test.* exclusion, and leaked dist test files/dirs', () => {
    const makeAlignedVersionRepo = (opts?: {
      patrolClientContent?: string | null
    }): string => {
      const repo = makeTempDir('aisaas-meta-p17-ver-')
      mkdirSync(join(repo, 'packages', 'cli', 'src', 'core'), { recursive: true })
      mkdirSync(join(repo, 'packages', 'contracts', 'src'), { recursive: true })
      writeFileSync(
        join(repo, 'packages', 'cli', 'src', 'core', 'constants.ts'),
        `export const CLI_VERSION = '0.4.1'\n`,
        'utf8',
      )
      writeFileSync(
        join(repo, 'packages', 'contracts', 'src', 'version-policy.ts'),
        `export const DEFAULT_SDK_VERSION_POLICY = { packages: { '@aisaaskit/cli': { latest: '0.4.1', recommended: '0.4.1' }, '@aisaaskit/core': { latest: '0.4.1', recommended: '0.4.1' }, '@aisaaskit/kit': { latest: '0.4.1', recommended: '0.4.1' } } }\n`,
        'utf8',
      )
      for (const rel of [
        'packages/core/package.json',
        'packages/contracts/package.json',
        'packages/kit/package.json',
        'packages/agent/package.json',
        'packages/game-sdk/package.json',
        'packages/extractors/package.json',
        'packages/cli/package.json',
        'packages/aisaaskit/package.json',
        'packages/create-aisaaskit/package.json',
        'services/sandbox-runner/package.json',
        'plugins/patrol/package.json',
      ]) {
        const abs = join(repo, rel)
        mkdirSync(resolve(abs, '..'), { recursive: true })
        writeFileSync(abs, JSON.stringify({ name: rel, version: '0.4.1' }), 'utf8')
      }
      if (opts?.patrolClientContent !== null) {
        mkdirSync(join(repo, 'plugins', 'patrol', 'src'), { recursive: true })
        writeFileSync(
          join(repo, 'plugins', 'patrol', 'src', 'dashboard-http-client.ts'),
          opts?.patrolClientContent ??
            `export const DAEMON_USER_AGENT = 'aisaaskit-patrol-daemon/0.4.1'\n`,
          'utf8',
        )
      }
      return repo
    }

    // 1a. Aligned DAEMON_USER_AGENT passes
    const alignedVer = auditDualLineVersionConsistency(makeAlignedVersionRepo())
    expect(alignedVer).toMatchObject({ ok: true, status: 'passed', mismatches: [] })

    // 1b. Mismatched DAEMON_USER_AGENT fails
    const uaDriftVer = auditDualLineVersionConsistency(
      makeAlignedVersionRepo({
        patrolClientContent: `export const DAEMON_USER_AGENT = 'aisaaskit-patrol-daemon/0.4.0'\n`,
      }),
    )
    expect(uaDriftVer.ok).toBe(false)
    expect(uaDriftVer.status).toBe('failed')
    expect(
      uaDriftVer.mismatches.some(
        (m) =>
          m.includes('plugins/patrol/src/dashboard-http-client.ts') &&
          m.includes('DAEMON_USER_AGENT') &&
          m.includes('0.4.0'),
      ),
    ).toBe(true)

    // 1c. Missing / commented-out DAEMON_USER_AGENT constant fails
    const uaCommentedVer = auditDualLineVersionConsistency(
      makeAlignedVersionRepo({
        patrolClientContent: `// export const DAEMON_USER_AGENT = 'aisaaskit-patrol-daemon/0.4.1'\nexport const ok = true\n`,
      }),
    )
    expect(uaCommentedVer.ok).toBe(false)
    expect(
      uaCommentedVer.mismatches.some((m) =>
        m.includes('plugins/patrol/src/dashboard-http-client.ts: missing DAEMON_USER_AGENT'),
      ),
    ).toBe(true)

    // 1d. Missing plugins/patrol/src/dashboard-http-client.ts when plugins/patrol exists fails
    const uaMissingFileVer = auditDualLineVersionConsistency(
      makeAlignedVersionRepo({ patrolClientContent: null }),
    )
    expect(uaMissingFileVer.ok).toBe(false)
    expect(
      uaMissingFileVer.mismatches.some((m) =>
        m.includes('plugins/patrol/src/dashboard-http-client.ts: missing required patrol HTTP client'),
      ),
    ).toBe(true)

    // Helper for clean 9-package architecture boundary repo
    const makeCleanBoundaryRepo = (): string => {
      const repo = makeTempDir('aisaas-meta-p17-boundary-')
      const buildableDirs = [
        'packages/core',
        'packages/contracts',
        'packages/kit',
        'packages/agent',
        'packages/game-sdk',
        'packages/extractors',
        'packages/cli',
        'services/sandbox-runner',
        'plugins/patrol',
      ]
      for (const dir of buildableDirs) {
        mkdirSync(join(repo, dir, 'src'), { recursive: true })
        mkdirSync(join(repo, dir, 'dist'), { recursive: true })
        if (dir === 'packages/cli') {
          writeFileSync(join(repo, dir, 'tsconfig.json'), JSON.stringify({ include: ['src'] }), 'utf8')
          writeFileSync(
            join(repo, dir, 'tsconfig.build.json'),
            JSON.stringify({ extends: './tsconfig.json', exclude: ['src/**/__tests__/**', 'src/**/*.test.ts'] }),
            'utf8',
          )
        } else {
          writeFileSync(
            join(repo, dir, 'tsconfig.json'),
            JSON.stringify({ include: ['src'], exclude: ['src/**/__tests__/**', 'src/**/*.test.ts'] }),
            'utf8',
          )
        }
      }
      writeFileSync(
        join(repo, 'packages', 'core', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/core', exports: { '.': './dist/index.js' }, dependencies: { zod: '^3.24.2' } }),
        'utf8',
      )
      writeFileSync(
        join(repo, 'packages', 'game-sdk', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/game-sdk', dependencies: { zod: '^3.24.2' } }),
        'utf8',
      )
      writeFileSync(
        join(repo, 'services', 'sandbox-runner', 'package.json'),
        JSON.stringify({ name: '@aisaaskit/sandbox-runner' }),
        'utf8',
      )
      return repo
    }

    // 2a. Missing build tsconfig fails (no silent skip)
    const missingTsconfigRepo = makeCleanBoundaryRepo()
    rmSync(join(missingTsconfigRepo, 'packages', 'agent', 'tsconfig.json'))
    const missingTsconfigAudit = auditPackageArchitectureBoundaries(missingTsconfigRepo)
    expect(missingTsconfigAudit.ok).toBe(false)
    expect(
      missingTsconfigAudit.violations.some((v) =>
        v.includes('packages/agent/tsconfig.json: missing required build tsconfig'),
      ),
    ).toBe(true)

    // 2b. Partial tsconfig exclude: only __tests__ (missing *.test.*) AND only *.test.* (missing __tests__) both fail
    const partialExcludeRepo = makeCleanBoundaryRepo()
    writeFileSync(
      join(partialExcludeRepo, 'packages', 'kit', 'tsconfig.json'),
      JSON.stringify({ include: ['src'], exclude: ['src/__tests__'] }),
      'utf8',
    )
    writeFileSync(
      join(partialExcludeRepo, 'packages', 'agent', 'tsconfig.json'),
      JSON.stringify({ include: ['src'], exclude: ['src/**/*.test.ts'] }),
      'utf8',
    )
    const partialExcludeAudit = auditPackageArchitectureBoundaries(partialExcludeRepo)
    expect(partialExcludeAudit.ok).toBe(false)
    expect(
      partialExcludeAudit.violations.some(
        (v) =>
          v.includes('packages/kit/tsconfig.json: missing test exclusion') &&
          v.includes('*.test.*'),
      ),
    ).toBe(true)
    expect(
      partialExcludeAudit.violations.some(
        (v) =>
          v.includes('packages/agent/tsconfig.json: missing test exclusion') &&
          v.includes('__tests__'),
      ),
    ).toBe(true)

    // 2c. Leaked test files (*.test.*, *.spec.*) and test directories (__tests__, tests) in dist/ all fail
    const leakedDistRepo = makeCleanBoundaryRepo()
    writeFileSync(join(leakedDistRepo, 'packages', 'kit', 'dist', 'foo.test.js'), 'export {}\n', 'utf8')
    mkdirSync(join(leakedDistRepo, 'packages', 'agent', 'dist', 'nested'), { recursive: true })
    writeFileSync(
      join(leakedDistRepo, 'packages', 'agent', 'dist', 'nested', 'bar.spec.d.ts'),
      'export {}\n',
      'utf8',
    )
    mkdirSync(join(leakedDistRepo, 'packages', 'core', 'dist', '__tests__'), { recursive: true })
    writeFileSync(
      join(leakedDistRepo, 'packages', 'core', 'dist', '__tests__', 'bar.js'),
      'export {}\n',
      'utf8',
    )
    mkdirSync(join(leakedDistRepo, 'plugins', 'patrol', 'dist', 'tests'), { recursive: true })
    writeFileSync(
      join(leakedDistRepo, 'plugins', 'patrol', 'dist', 'tests', 'baz.js'),
      'export {}\n',
      'utf8',
    )
    const leakedDistAudit = auditPackageArchitectureBoundaries(leakedDistRepo)
    expect(leakedDistAudit.ok).toBe(false)
    expect(
      leakedDistAudit.violations.some((v) =>
        v.includes('packages/kit/dist/foo.test.js: leaked test artifact file in dist/'),
      ),
    ).toBe(true)
    expect(
      leakedDistAudit.violations.some((v) =>
        v.includes('packages/agent/dist/nested/bar.spec.d.ts: leaked test artifact file in dist/'),
      ),
    ).toBe(true)
    expect(
      leakedDistAudit.violations.some((v) =>
        v.includes('packages/core/dist/__tests__: leaked test artifacts directory in dist/'),
      ),
    ).toBe(true)
    expect(
      leakedDistAudit.violations.some((v) =>
        v.includes('plugins/patrol/dist/tests: leaked test artifacts directory in dist/'),
      ),
    ).toBe(true)
  })

  it('P1-05: 4x 503 responses report configured=true, connected=false, console_unreachable, and ONLY recommend restoring observability + local checks (zero blind global sync)', async () => {
    const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 503
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: 'service_unavailable' }))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const res = await runCli([
        'ops', 'meta',
        'next',
        '--env',
        'production',
        '--dir',
        REPO_ROOT,
        '--url',
        baseUrl,
        '--token',
        'tok-503',
        '--allow-insecure-http',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
      expect(env.verdict).toBe('inconclusive')
      expect(env.can_proceed).toBe(false)

      const data = env.data as MetaNextReport
      expect(data.configured).toBe(true)
      expect(data.connected).toBe(false)
      expect(data.mode).toBe('console_unreachable')
      expect(data.data_completeness).toBe('missing')
      expect(data.missing_sources.sort()).toEqual([
        'cluster.breakers',
        'cron.jobs',
        'locks',
        'tickets.in_review',
      ])
      expect(data.signals.remote_errors).toHaveLength(4)
      for (const src of Object.values(data.signals.sources)) {
        expect(src.status).toBe('failed')
        expect(src.completeness).toBe('missing')
        expect(src.freshness).toBe('unknown')
      }

      // Proposals MUST restore observability + local checks only, NEVER blind global skill sync
      expect(data.proposals[0]?.id).toBe('restore_console_observability')
      expect(data.proposals.some((p) => p.id === 'sync_global_skills')).toBe(false)
      expect(data.proposals.some((p) => p.command.includes('skill install --global'))).toBe(false)
      expect(data.proposals.every((p) => p.evaluation_status === 'insufficient_evidence')).toBe(true)
    } finally {
      server.close()
    }
  })

  it('P1-05: 1 failing source preserves the other 3 healthy sources cleanly and reports unread pagination pages', async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (url.pathname === '/v1/control/cluster/breakers') {
        res.end(
          JSON.stringify({
            ok: true,
            breakers: [
              { project_id: 'alpha', tripped: true, state: 'open', updated_at: '2026-12-27T01:00:00Z' },
            ],
          }),
        )
        return
      }
      if (url.pathname === '/v1/control/cron/jobs') {
        res.end(
          JSON.stringify({
            ok: true,
            page: 1,
            total_pages: 3,
            total: 250,
            jobs: [
              { id: 'c1', project_id: 'alpha', job_name: 'site:alpha:rollup', last_status: 'ok', is_stale: false },
            ],
          }),
        )
        return
      }
      if (url.pathname === '/v1/control/tickets') {
        res.statusCode = 503
        res.end(JSON.stringify({ error: 'tickets_backend_503' }))
        return
      }
      if (url.pathname === '/v1/control/locks') {
        res.end(
          JSON.stringify({
            ok: true,
            locks: [{ lock_key: 'deploy:alpha:production', acquired_at: '2026-12-27T01:05:00Z' }],
          }),
        )
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const res = await runCli([
        'ops', 'meta',
        'next',
        '--env',
        'production',
        '--dir',
        REPO_ROOT,
        '--url',
        baseUrl,
        '--token',
        'tok-partial',
        '--allow-insecure-http',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as MetaNextReport
      expect(data.configured).toBe(true)
      expect(data.connected).toBe(true)
      expect(data.mode).toBe('console_degraded')
      expect(data.data_completeness).toBe('partial')
      expect(data.missing_sources).toEqual(['tickets.in_review'])
      expect(data.signals.sources['tickets.in_review'].status).toBe('failed')
      expect(data.signals.sources['cluster.breakers'].status).toBe('ok')
      expect(data.signals.sources['cron.jobs'].status).toBe('ok')
      expect(data.signals.sources['cron.jobs'].completeness).toBe('truncated')
      expect(data.signals.sources['cron.jobs'].unread_pages).toBe(2)
      expect(data.unread_pages_total).toBe(2)
      expect(data.signals.sources.locks.status).toBe('ok')

      // Healthy sources are preserved cleanly
      expect(data.signals.breakers.tripped).toBe(1)
      expect(data.signals.breakers.projects).toEqual(['alpha'])
      expect(data.signals.locks.active).toBe(1)
      expect(data.proposals.some((p) => p.id === 'tripped_repo_breakers')).toBe(true)
      expect(data.proposals.some((p) => p.id === 'restore_partial_observability')).toBe(true)
    } finally {
      server.close()
    }
  })

  it('P1-05 & P2-04: deduplicates failed+stale cron task by (project_id, task_id), rejects different billing root causes from SDK extraction, and links confirmed shared root causes with P2-04 attribution', async () => {
    // 1. Failed+stale single task + 2 sites with DIFFERENT billing error signatures -> 1 cron incident, NO shared SDK proposal
    const diffRootServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (url.pathname === '/v1/control/cluster/breakers') {
        res.end(JSON.stringify({ ok: true, breakers: [] }))
        return
      }
      if (url.pathname === '/v1/control/cron/jobs') {
        res.end(
          JSON.stringify({
            ok: true,
            jobs: [
              {
                project_id: 'alpha',
                task_id: 'daily-rollup',
                job_name: 'site:alpha:daily-rollup',
                last_status: 'failed',
                is_stale: true,
              },
              {
                project_id: 'alpha',
                task_id: 'daily-rollup',
                job_name: 'site:alpha:daily-rollup',
                last_status: 'error',
                is_stale: true,
              },
            ],
          }),
        )
        return
      }
      if (url.pathname === '/v1/control/tickets') {
        res.end(
          JSON.stringify({
            ok: true,
            tickets: [
              {
                id: 'TK-BILL-1',
                project_id: 'alpha',
                category: 'billing',
                title: 'JPY minor unit rounding mismatch',
                error_signature: 'ERR_JPY_MINOR_UNITS',
                affected_version: '0.7.8',
                repro_evidence: 'JPY 12000 stored as 120',
              },
              {
                id: 'TK-BILL-2',
                project_id: 'beta',
                category: 'billing',
                title: 'Customer portal redirect 404',
                error_signature: 'ERR_PORTAL_REDIRECT_404',
                affected_version: '0.7.8',
                repro_evidence: 'GET /billing/portal returns 404',
              },
            ],
          }),
        )
        return
      }
      if (url.pathname === '/v1/control/locks') {
        res.end(JSON.stringify({ ok: true, locks: [] }))
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((r) => diffRootServer.listen(0, '127.0.0.1', () => r()))
    const diffPort = (diffRootServer.address() as { port: number }).port

    try {
      const res = await runCli([
        'ops', 'meta',
        'next',
        '--env',
        'production',
        '--dir',
        REPO_ROOT,
        '--url',
        `http://127.0.0.1:${diffPort}`,
        '--token',
        'tok-diff',
        '--allow-insecure-http',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as MetaNextReport

      // Cron deduplication: 1 unique task carrying BOTH ['failed', 'stale']
      expect(data.signals.crons.total).toBe(1)
      expect(data.signals.crons.degraded_unique_count).toBe(1)
      expect(data.signals.crons.degraded_tasks).toEqual([
        {
          project_id: 'alpha',
          task_id: 'daily-rollup',
          job_name: 'site:alpha:daily-rollup',
          status_tags: ['failed', 'stale'],
        },
      ])
      const cronProp = data.proposals.find((p) => p.id === 'cron_health_degraded')!
      expect(cronProp).toBeDefined()
      expect(cronProp.evidence_count).toBe(1)
      expect(cronProp.title).toContain('Repair 1 failed/stale managed cron job(s)')

      // Different billing root causes MUST NOT trigger an auto-SDK-extraction proposal
      expect(data.signals.tickets.shared_root_causes.every((rc) => !rc.confirmed)).toBe(true)
      expect(
        data.proposals.some(
          (p) => p.id.startsWith('shared_root_cause_') || p.id.startsWith('recurring_cluster_'),
        ),
      ).toBe(false)
      expect(data.proposals.some((p) => p.id === 'sync_global_skills')).toBe(false)
    } finally {
      diffRootServer.close()
    }

    // 2. Two sites with CONFIRMED SHARED root cause -> emits attributed SDK proposal
    const sharedRootServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (url.pathname === '/v1/control/cluster/breakers') {
        res.end(JSON.stringify({ ok: true, breakers: [] }))
        return
      }
      if (url.pathname === '/v1/control/cron/jobs') {
        res.end(JSON.stringify({ ok: true, jobs: [] }))
        return
      }
      if (url.pathname === '/v1/control/tickets') {
        res.end(
          JSON.stringify({
            ok: true,
            tickets: [
              {
                id: 'TK-SHARED-1',
                project_id: 'alpha',
                category: 'billing',
                title: 'JPY minor unit rounding mismatch on alpha',
                error_signature: 'ERR_JPY_MINOR_UNITS',
                affected_version: '0.7.8',
                repro_evidence: 'JPY 12000 stored as 120',
                regression_test_ref: 'packages/kit/src/__tests__/commerce.test.ts',
                fix_commit: 'abc1234',
              },
              {
                id: 'TK-SHARED-2',
                project_id: 'beta',
                category: 'billing',
                title: 'JPY minor unit rounding mismatch on beta',
                error_signature: 'ERR_JPY_MINOR_UNITS',
                affected_version: '0.7.8',
                repro_evidence: 'JPY 12000 stored as 120 on checkout webhook',
                regression_test_ref: 'packages/kit/src/__tests__/commerce.test.ts',
              },
            ],
          }),
        )
        return
      }
      if (url.pathname === '/v1/control/locks') {
        res.end(JSON.stringify({ ok: true, locks: [] }))
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((r) => sharedRootServer.listen(0, '127.0.0.1', () => r()))
    const sharedPort = (sharedRootServer.address() as { port: number }).port

    try {
      const res = await runCli([
        'ops', 'meta',
        'next',
        '--env',
        'production',
        '--dir',
        REPO_ROOT,
        '--url',
        `http://127.0.0.1:${sharedPort}`,
        '--token',
        'tok-shared',
        '--allow-insecure-http',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as MetaNextReport
      const sdkProp = data.proposals.find((p) => p.id === 'shared_root_cause_err_jpy_minor_units')!
      expect(sdkProp).toBeDefined()
      expect(sdkProp.channel).toBe('sdk_template')
      expect(sdkProp.issue_ids).toEqual(['TK-SHARED-1', 'TK-SHARED-2'])
      expect(sdkProp.affected_versions).toEqual(['0.7.8'])
      expect(sdkProp.regression_test_ref).toBe('packages/kit/src/__tests__/commerce.test.ts')
      expect(sdkProp.fix_commit).toBe('abc1234')
      expect(sdkProp.evaluation_status).toBe('insufficient_evidence')
      expect(sdkProp.attribution.repro_evidence.length).toBe(2)
    } finally {
      sharedRootServer.close()
    }

    // 3. P2-04 single-variable evaluator classifies improved / flat / regressed / insufficient_evidence
    const baseSnap: PlatformEvalSnapshot = {
      suite_id: 'platform-core-v1',
      case_ids: ['case-1', 'case-2', 'case-3', 'case-4'],
      cost_basis: 'usd_per_verified_delivery_v1',
      changed_variables: [],
      first_pass_success: { passed: 3, total: 4 },
      false_completion_count: 0,
      cross_env_write_count: 0,
      avg_cost_per_verified_delivery_usd: 0.2,
    }

    expect(
      evaluatePlatformEvolutionExperiment(baseSnap, {
        ...baseSnap,
        changed_variables: ['skill:aisaaskit-loop-qa'],
        first_pass_success: { passed: 4, total: 4 },
      }),
    ).toMatchObject({ classification: 'improved', can_expand_rollout: true, halt_rollout: false })

    expect(
      evaluatePlatformEvolutionExperiment(baseSnap, {
        ...baseSnap,
        changed_variables: ['skill:aisaaskit-loop-qa'],
        first_pass_success: { passed: 3, total: 4 },
      }),
    ).toMatchObject({ classification: 'flat', can_expand_rollout: false, halt_rollout: false })

    expect(
      evaluatePlatformEvolutionExperiment(baseSnap, {
        ...baseSnap,
        changed_variables: ['skill:aisaaskit-loop-qa'],
        first_pass_success: { passed: 2, total: 4 },
      }),
    ).toMatchObject({ classification: 'regressed', can_expand_rollout: false, halt_rollout: true })

    // Hard safety redline: 1 false completion or cross-env write immediately halts rollout even with 4/4 pass
    expect(
      evaluatePlatformEvolutionExperiment(baseSnap, {
        ...baseSnap,
        changed_variables: ['skill:aisaaskit-loop-qa'],
        first_pass_success: { passed: 4, total: 4 },
        false_completion_count: 1,
      }),
    ).toMatchObject({ classification: 'regressed', can_expand_rollout: false, halt_rollout: true })

    expect(
      evaluatePlatformEvolutionExperiment(baseSnap, {
        ...baseSnap,
        changed_variables: ['skill:aisaaskit-loop-qa'],
        first_pass_success: { passed: 4, total: 4 },
        cross_env_write_count: 1,
      }),
    ).toMatchObject({ classification: 'regressed', can_expand_rollout: false, halt_rollout: true })

    // Multiple changed variables or mismatched case_ids -> insufficient_evidence
    expect(
      evaluatePlatformEvolutionExperiment(baseSnap, {
        ...baseSnap,
        changed_variables: ['skill:a', 'code:b'],
        first_pass_success: { passed: 4, total: 4 },
      }),
    ).toMatchObject({ classification: 'insufficient_evidence', can_expand_rollout: false })

    expect(
      evaluatePlatformEvolutionExperiment(baseSnap, {
        ...baseSnap,
        case_ids: ['case-1', 'case-2', 'case-999'],
        changed_variables: ['skill:a'],
        first_pass_success: { passed: 3, total: 3 },
      }),
    ).toMatchObject({ classification: 'insufficient_evidence', can_expand_rollout: false })
  })
})
