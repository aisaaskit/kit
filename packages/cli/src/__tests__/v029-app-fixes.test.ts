import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES, GraphDiffSchema } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { capabilityReport } from '../services/project/capabilities/index.js'
import { compileAppGraph, parseAppGraphJson } from '../services/project/graph.js'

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

describe('v0.2.9 CLI P1/P2 fixes', () => {
  describe('TK-6dcc3be21fea: app.upgrade --apply --install surfaces install failures honestly', () => {
    it('throws UPGRADE_INSTALL_FAILED (exit 1, ok: false) with plan + stderr/stdout tails when package manager install exits non-zero', async () => {
      const root = makeTempDir('aisaas-upgrade-install-fail-')
      const appDir = join(root, 'demo-app')
      const binDir = makeTempDir('aisaas-fake-pm-fail-')

      const initRes = await runCli(
        ['project', 'init', 'Demo App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Downgrade package.json slightly so upgrade applies real changes and create node_modules
      const pkgPath = join(appDir, 'package.json')
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      pkg.dependencies['@aisaaskit/core'] = '^0.1.0'
      pkg.dependencies['@aisaaskit/kit'] = '^0.2.0'
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
      mkdirSync(join(appDir, 'node_modules'), { recursive: true })

      // Fake npm that outputs long stdout + long stderr with ETARGET and exits 1
      const fakeNpm = join(binDir, 'npm')
      writeFileSync(
        fakeNpm,
        `#!/usr/bin/env node
process.stdout.write('STDOUT_PAD_'.repeat(120) + '\\nResolving packages...\\n')
process.stderr.write('STDERR_PAD_'.repeat(180) + '\\nnpm error code ETARGET\\nnpm error notarget No matching version found for @aisaaskit/kit@^0.2.99\\n')
process.exit(1)
`,
        'utf8',
      )
      chmodSync(fakeNpm, 0o755)

      const prevPath = process.env.PATH
      try {
        process.env.PATH = `${binDir}:${prevPath ?? ''}`
        const res = await runCli(
          ['project', 'upgrade', '--dir', appDir, '--apply', '--install', '--json'],
          { cwd: root },
        )
        expect(res.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          error: { code: string; reason: string; exit_code: number }
          data: {
            dry_run: boolean
            applied: boolean
            installed: boolean
            install_command: string
            install_exit_code: number
            install_stderr_tail: string
            install_stdout_tail: string
            package_changes: unknown[]
            before: unknown
            after: unknown
          }
        }
        expect(env.ok).toBe(false)
        expect(env.error.code).toBe('UPGRADE_INSTALL_FAILED')
        expect(env.error.exit_code).toBe(EXIT_CODES.EXECUTION_FAILED)
        expect(env.error.reason).toContain('ETARGET')
        expect(env.data.dry_run).toBe(false)
        expect(env.data.applied).toBe(true)
        expect(env.data.installed).toBe(false)
        expect(env.data.install_command).toBe('npm install --no-audit --no-fund')
        expect(env.data.install_exit_code).toBe(1)
        expect(env.data.install_stderr_tail).toContain('ETARGET')
        expect(env.data.install_stderr_tail.length).toBeLessThanOrEqual(1200)
        expect(env.data.install_stdout_tail).toContain('Resolving packages...')
        expect(env.data.install_stdout_tail.length).toBeLessThanOrEqual(600)
        expect(Array.isArray(env.data.package_changes)).toBe(true)
        expect(env.data.before).toBeTruthy()
        expect(env.data.after).toBeTruthy()
      } finally {
        if (prevPath === undefined) delete process.env.PATH
        else process.env.PATH = prevPath
      }
    })

    it('throws UPGRADE_INSTALL_FAILED on spawn error (ENOENT) when package manager binary is unavailable', async () => {
      const root = makeTempDir('aisaas-upgrade-spawn-err-')
      const appDir = join(root, 'pnpm-app')
      const emptyBinDir = makeTempDir('aisaas-empty-path-')

      const initRes = await runCli(
        ['project', 'init', 'Pnpm App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      writeFileSync(join(appDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8')

      const prevPath = process.env.PATH
      try {
        process.env.PATH = emptyBinDir
        const res = await runCli(
          ['project', 'upgrade', '--dir', appDir, '--apply', '--install', '--json'],
          { cwd: root },
        )
        expect(res.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          error: { code: string; reason: string }
          data: {
            installed: boolean
            install_exit_code: number
            install_command: string
            install_stderr_tail: string
          }
        }
        expect(env.ok).toBe(false)
        expect(env.error.code).toBe('UPGRADE_INSTALL_FAILED')
        expect(env.data.installed).toBe(false)
        expect(env.data.install_exit_code).toBe(1)
        expect(env.data.install_command).toBe('pnpm install --no-frozen-lockfile')
        expect(env.data.install_stderr_tail).toMatch(/ENOENT|pnpm/i)
      } finally {
        if (prevPath === undefined) delete process.env.PATH
        else process.env.PATH = prevPath
      }
    })

    it('succeeds with installed: true when package manager install exits 0', async () => {
      const root = makeTempDir('aisaas-upgrade-install-ok-')
      const appDir = join(root, 'ok-app')
      const binDir = makeTempDir('aisaas-fake-pm-ok-')

      const initRes = await runCli(
        ['project', 'init', 'Ok App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      mkdirSync(join(appDir, 'node_modules'), { recursive: true })

      const fakeNpm = join(binDir, 'npm')
      writeFileSync(fakeNpm, '#!/usr/bin/env bash\necho "added 10 packages"\nexit 0\n', 'utf8')
      chmodSync(fakeNpm, 0o755)

      const prevPath = process.env.PATH
      try {
        process.env.PATH = `${binDir}:${prevPath ?? ''}`
        const res = await runCli(
          ['project', 'upgrade', '--dir', appDir, '--apply', '--install', '--json'],
          { cwd: root },
        )
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          data: { applied: boolean; installed: boolean; install_required: boolean }
        }
        expect(env.ok).toBe(true)
        expect(env.data.applied).toBe(true)
        expect(env.data.installed).toBe(true)
        expect(env.data.install_required).toBe(false)
      } finally {
        if (prevPath === undefined) delete process.env.PATH
        else process.env.PATH = prevPath
      }
    }, 15_000)
  })

  describe('TK-71723950ff2d: app.graph.diff envelope unwrapping & scoped route emits edges', () => {
    it('unwraps app.graph.export --json CLI envelopes and nested { graph }/{ data } wrappers in app.graph.diff', async () => {
      const root = makeTempDir('aisaas-graph-envelope-')
      const appDir = join(root, 'env-demo')

      const initRes = await runCli(
        ['project', 'init', 'Env Demo', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // Redirect `app graph export --json` stdout directly into a file (CLI envelope!)
      const expRes = await runCli(
        ['project', 'graph', 'export', '--dir', appDir, '--no-write', '--json'],
        { cwd: root },
      )
      expect(expRes.exitCode).toBe(EXIT_CODES.OK)
      const envelopeFile = join(root, 'exported-envelope.json')
      writeFileSync(envelopeFile, expRes.stdout, 'utf8')

      // 1. app graph diff on two CLI envelope files succeeds with 0 changes
      const selfDiff = await runCli(
        ['project', 'graph', 'diff', envelopeFile, envelopeFile, '--json'],
        { cwd: root },
      )
      expect(selfDiff.exitCode).toBe(EXIT_CODES.OK)
      const diffData = GraphDiffSchema.parse(JSON.parse(selfDiff.stdout).data)
      expect(diffData.has_breaking).toBe(false)
      expect(diffData.added_nodes).toEqual([])
      expect(diffData.removed_nodes).toEqual([])
      expect(diffData.added_edges).toEqual([])
      expect(diffData.removed_edges).toEqual([])

      // 2. Also accepts { graph: ... }, { data: { graph: ... } }, { ok: true, data: <rawGraph> }, and raw AppGraph
      const parsedEnv = JSON.parse(expRes.stdout) as { data: { graph: Record<string, unknown> } }
      const rawGraph = parsedEnv.data.graph
      const graphOnlyWrapper = join(root, 'graph-wrapper.json')
      const dataRawWrapper = join(root, 'data-raw-wrapper.json')
      const rawGraphFile = join(root, 'raw-graph.json')
      writeFileSync(graphOnlyWrapper, JSON.stringify({ graph: rawGraph }), 'utf8')
      writeFileSync(dataRawWrapper, JSON.stringify({ ok: true, data: rawGraph }), 'utf8')
      writeFileSync(rawGraphFile, JSON.stringify(rawGraph), 'utf8')

      for (const candidate of [graphOnlyWrapper, dataRawWrapper, rawGraphFile]) {
        const res = await runCli(
          ['project', 'graph', 'diff', envelopeFile, candidate, '--json'],
          { cwd: root },
        )
        expect(res.exitCode, candidate).toBe(EXIT_CODES.OK)
        expect(JSON.parse(res.stdout).data.has_breaking).toBe(false)
      }

      // 3. app graph query --graph <envelopeFile> also works
      const queryRes = await runCli(
        ['project', 'graph', 'query', 'tracking_event:tool_generated', '--graph', envelopeFile, '--json'],
        { cwd: root },
      )
      expect(queryRes.exitCode).toBe(EXIT_CODES.OK)

      // 4. Failed error envelope is still rejected cleanly
      expect(() =>
        parseAppGraphJson({ ok: false, data: null, error: { code: 'FAIL', reason: 'nope' } }),
      ).toThrow()
    })

    it('scans each route handler body individually so sibling routes in server/index.ts never get spurious emits edges', () => {
      const dir = makeTempDir('aisaas-scoped-emits-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, 'shared'), { recursive: true })

      writeFileSync(dir + '/aisaas.config.ts', `export default { projectId: 'scoped-emits-demo' }\n`, 'utf8')
      writeFileSync(
        join(dir, 'shared', 'tracking.ts'),
        `export const tracking = {
  events: {
    bulk_audit_started: { source: 'server', passive: false, destinations: ['first_party'] },
    bulk_audit_completed: { source: 'server', passive: false, destinations: ['first_party'] },
    tool_generated: { source: 'server', passive: false, destinations: ['first_party'] },
  },
}
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `import { Hono } from 'hono'
const app = new Hono()

app.get('/api/health', (c) => {
  return c.json({ ok: true, env: 'local' })
})

app.post('/api/tool/bulk-audit', async (c) => {
  const tag = \`audit-\${Date.now()}\`
  const re = /foo\\)/
  void tag
  void re
  emit(c, 'bulk_audit_started')
  emit(c, 'bulk_audit_completed')
  return c.json({ ok: true })
})

app.get('/api/reports/:id', async (c) => {
  const id = c.req.param('id')
  return c.json({ id, status: 'ready' })
})

async function handleCollectEvents(c: any) {
  return c.json({ accepted: true })
}
app.post('/api/events', handleCollectEvents)

async function handleAnalyze(c: any) {
  emit(c, 'tool_generated')
  return c.json({ ok: true })
}
app.post('/api/tool/analyze', handleAnalyze)

export default app
`,
        'utf8',
      )

      const graph = compileAppGraph(dir)
      const emitsFor = (actionId: string) =>
        graph.edges
          .filter((e) => e.from === actionId && e.kind === 'emits')
          .map((e) => e.to)
          .sort()

      // Only /api/tool/bulk-audit emits bulk_audit_* events
      expect(emitsFor('action:tool_bulk_audit')).toEqual([
        'tracking_event:bulk_audit_completed',
        'tracking_event:bulk_audit_started',
      ])

      // Delegated helper /api/tool/analyze emits only tool_generated
      expect(emitsFor('action:tool_analyze')).toEqual(['tracking_event:tool_generated'])

      // Sibling routes MUST NOT inherit emits edges from bulk-audit or analyze
      expect(emitsFor('action:health')).toEqual([])
      expect(emitsFor('action:reports_id')).toEqual([])
      expect(emitsFor('action:events')).toEqual([])
    })

    it('does not attach spurious tool_started/tool_generated emits edges to health or events routes in scaffolded tool-first app', async () => {
      const root = makeTempDir('aisaas-tpl-scoped-emits-')
      const appDir = join(root, 'tpl-app')
      const initRes = await runCli(
        ['project', 'init', 'Tpl App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const graph = compileAppGraph(appDir)
      const emitsFor = (actionId: string) =>
        graph.edges.filter((e) => e.from === actionId && e.kind === 'emits').map((e) => e.to)

      expect(emitsFor('action:health')).toEqual([])
      expect(emitsFor('action:events')).toEqual([])
      expect(emitsFor('action:qa_counts')).toEqual([])
    })
  })

  describe('TK-025fa1f1c96a: semantic auth & billing checks on tests/business.mjs', () => {
    it('passes capability.auth and capability.billing with semantic alternatives (no literal "logout" or "negative")', async () => {
      const root = makeTempDir('aisaas-cap-semantic-')
      const appDir = join(root, 'sem-app')
      const initRes = await runCli(
        ['project', 'init', 'Sem App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      const addRes = await runCli(['project', 'add', 'billing', '--dir', appDir, '--json'], { cwd: root })
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)

      const bizPath = join(appDir, 'tests', 'business.mjs')

      // Variant 1: sign-out + checkout + entitlement + 401/403 (NO literal "logout", NO literal "negative")
      writeFileSync(
        bizPath,
        `// Business journey using semantic auth & billing assertions
await testSignUp()
await testSignIn()
await clickButton('#sign-out')
await verifyCheckoutFlow()
await verifyEntitlementAccess()
assert.equal(unauthRes.status, 401)
assert.equal(forbiddenRes.status, 403)
`,
        'utf8',
      )
      expect(capabilityReport(appDir, 'auth')).toMatchObject({ state: 'installed', missing: [] })
      expect(capabilityReport(appDir, 'billing')).toMatchObject({ state: 'installed', missing: [] })
      const verify1 = await runCli(['project', 'verify', '--dir', appDir, '--json'], { cwd: root })
      expect(verify1.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(verify1.stdout).data.passed).toBe(true)

      // Variant 2: google-oauth + /api/auth/me + bad-signature webhook + billing checkout
      writeFileSync(
        bizPath,
        `// OAuth + Paddle webhook journey
await testGoogleOAuth('/api/auth/google')
await fetch('/api/auth/me')
await fetch('/api/billing/checkout', { method: 'POST' })
await postWebhookWith('bad-signature')
`,
        'utf8',
      )
      expect(capabilityReport(appDir, 'auth')).toMatchObject({ state: 'installed', missing: [] })
      expect(capabilityReport(appDir, 'billing')).toMatchObject({ state: 'installed', missing: [] })

      // Variant 3: revoke / session-clear + paddle + denied
      writeFileSync(
        bizPath,
        `await createAccount()
await signIn()
await revokeSession()
await startPaddleSubscription()
assert(response.denied)
`,
        'utf8',
      )
      expect(capabilityReport(appDir, 'auth')).toMatchObject({ state: 'installed', missing: [] })
      expect(capabilityReport(appDir, 'billing')).toMatchObject({ state: 'installed', missing: [] })
    })

    it('still fails capability.auth and capability.billing when tests/business.mjs lacks session-clear/logout or negative/error assertions', async () => {
      const root = makeTempDir('aisaas-cap-missing-')
      const appDir = join(root, 'missing-app')
      await runCli(
        ['project', 'init', 'Missing App', '--template', 'tool-first', '--dir', appDir, '--json'],
        { cwd: root },
      )
      await runCli(['project', 'add', 'billing', '--dir', appDir, '--json'], { cwd: root })

      const bizPath = join(appDir, 'tests', 'business.mjs')

      // Missing auth logout/signout/session-clear AND missing billing negative/4xx/error check
      writeFileSync(
        bizPath,
        `await registerUser()
await loginUser()
await upgradeAccount()
await exportCsv()
`,
        'utf8',
      )
      const authRep = capabilityReport(appDir, 'auth')
      expect(authRep.state).toBe('declared')
      expect(authRep.missing.some((m) => m.includes('tests/business.mjs'))).toBe(true)

      const billingRep = capabilityReport(appDir, 'billing')
      expect(billingRep.state).toBe('declared')
      expect(billingRep.missing.some((m) => m.includes('tests/business.mjs'))).toBe(true)

      const verifyFail = await runCli(['project', 'verify', '--dir', appDir, '--json'], { cwd: root })
      expect(verifyFail.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(JSON.parse(verifyFail.stdout).ok).toBe(false)
    })
  })
})
