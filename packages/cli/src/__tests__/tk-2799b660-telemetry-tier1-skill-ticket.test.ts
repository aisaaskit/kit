import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { loadAvailableSkills } from '../services/essentials/skill.js'

const tempDirs: string[] = []
const activeServers: Array<ReturnType<typeof createServer>> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler)
  activeServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TK-2799b6603270: 1P telemetry readiness & probe, Tier-1 adopt, skill --skip-conflicting, and ops ticket get alias', () => {
  describe('1. Production 1P telemetry readiness in env check & doctor + --probe-telemetry', () => {
    function createTelemetryProject(opts?: {
      withDashboardUrl?: boolean
      withDashboardToken?: boolean
      siteUrl?: string
    }): string {
      const dir = makeTempDir('aisaas-tk2799-telemetry-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, '.aisaas'), { recursive: true })
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export default { projectId: 'listvaro', name: 'Listvaro' }\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'profile.yaml'),
        'project_id: listvaro\nautonomy_level: A2\n',
        'utf8',
      )
      writeFileSync(join(dir, 'aisaas.lock'), 'lock_version: 1\nproject_id: listvaro\n', 'utf8')
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `export function handle() { return '/e' }\n// createCollectHandler\n`,
        'utf8',
      )
      const prodVars: Record<string, string> = {
        ENVIRONMENT: 'production',
        ...(opts?.siteUrl ? { PUBLIC_BASE_URL: opts.siteUrl } : { PUBLIC_BASE_URL: 'https://listvaro.com' }),
        ...(opts?.withDashboardUrl ? { AISAAS_DASHBOARD_URL: 'https://console.aisaaskit.app' } : {}),
      }
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify(
          {
            name: 'listvaro',
            env: {
              sandbox: {
                name: 'listvaro-sandbox',
                vars: { ENVIRONMENT: 'sandbox', PUBLIC_BASE_URL: 'https://listvaro-sandbox.workers.dev' },
              },
              production: {
                name: 'listvaro-prod',
                vars: prodVars,
              },
            },
          },
          null,
          2,
        ),
        'utf8',
      )
      if (opts?.withDashboardToken) {
        writeFileSync(
          join(dir, '.dev.vars.production'),
          'AISAAS_DASHBOARD_TOKEN=tok_prod_1p_secret\n',
          'utf8',
        )
      }
      return dir
    }

    it('flags missing AISAAS_DASHBOARD_URL & AISAAS_DASHBOARD_TOKEN in env check and fails doctor --scope telemetry until configured', async () => {
      const missingDir = createTelemetryProject({
        withDashboardUrl: false,
        withDashboardToken: false,
      })

      const envMissing = await runCli(
        ['project', 'env', 'check', '--env', 'production', '--dir', missingDir, '--json'],
        { cwd: missingDir, disableTelemetry: true },
      )
      expect(envMissing.exitCode).toBe(EXIT_CODES.OK)
      const envMissingData = envMissing.result.envelope.data as {
        findings: Array<{ code: string }>
        telemetry_readiness: {
          ready: boolean
          required: boolean
          missing: string[]
          dashboard_url_configured: boolean
          dashboard_token_configured: boolean
        }
      }
      expect(envMissingData.telemetry_readiness.required).toBe(true)
      expect(envMissingData.telemetry_readiness.ready).toBe(false)
      expect(envMissingData.telemetry_readiness.dashboard_url_configured).toBe(false)
      expect(envMissingData.telemetry_readiness.dashboard_token_configured).toBe(false)
      expect(envMissingData.telemetry_readiness.missing).toEqual([
        'AISAAS_DASHBOARD_URL',
        'AISAAS_DASHBOARD_TOKEN',
      ])
      expect(envMissingData.findings.some((f) => f.code === 'MISSING_DASHBOARD_URL')).toBe(true)
      expect(envMissingData.findings.some((f) => f.code === 'MISSING_DASHBOARD_TOKEN')).toBe(true)

      const docMissing = await runCli(
        ['doctor', '--scope', 'telemetry', '--env', 'production', '--dir', missingDir, '--json'],
        { cwd: missingDir, disableTelemetry: true },
      )
      expect(docMissing.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(docMissing.result.envelope.error?.code).toBe('TELEMETRY_DOCTOR_FAILED')

      // Once configured, both env check and doctor --scope telemetry pass cleanly
      const readyDir = createTelemetryProject({
        withDashboardUrl: true,
        withDashboardToken: true,
      })
      const envReady = await runCli(
        ['project', 'env', 'check', '--env', 'production', '--dir', readyDir, '--json'],
        { cwd: readyDir, disableTelemetry: true },
      )
      expect(envReady.exitCode).toBe(EXIT_CODES.OK)
      const envReadyData = envReady.result.envelope.data as {
        telemetry_readiness: { ready: boolean; missing: string[] }
      }
      expect(envReadyData.telemetry_readiness.ready).toBe(true)
      expect(envReadyData.telemetry_readiness.missing).toEqual([])

      const docReady = await runCli(
        ['doctor', '--scope', 'telemetry', '--env', 'production', '--dir', readyDir, '--json'],
        { cwd: readyDir, disableTelemetry: true },
      )
      expect(docReady.exitCode).toBe(EXIT_CODES.OK)
      const docReadyData = docReady.result.envelope.data as {
        healthy: boolean
        checks: Array<{ name: string; ok: boolean }>
      }
      expect(docReadyData.healthy).toBe(true)
      expect(docReadyData.checks.find((c) => c.name === 'telemetry_readiness')?.ok).toBe(true)
    })

    it('supports --probe-telemetry in env check and doctor: verifies QA event forwarding and fails when Console does not receive it', async () => {
      let qaCount = 5
      let forwardToConsole = true
      let receivedQaHeader = ''
      let receivedQuery = ''

      const siteSrv = await startHttpServer((req, res) => {
        receivedQaHeader = String(req.headers['x-aisaas-qa'] ?? '')
        receivedQuery = req.url ?? ''
        if (req.method === 'POST' && req.url?.startsWith('/e')) {
          if (forwardToConsole) qaCount += 1
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(404)
        res.end()
      })

      const consoleSrv = await startHttpServer((req, res) => {
        if (
          req.method === 'GET' &&
          req.url === '/v1/projects/listvaro/environments/production/funnel'
        ) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              total_human_events: 42,
              excluded_qa_or_internal_events: qaCount,
            }),
          )
          return
        }
        res.writeHead(404)
        res.end()
      })

      const dir = createTelemetryProject({
        withDashboardUrl: true,
        withDashboardToken: true,
        siteUrl: siteSrv.url,
      })

      const prevDelay = process.env.AISAAS_TELEMETRY_PROBE_DELAY_MS
      process.env.AISAAS_TELEMETRY_PROBE_DELAY_MS = '0'
      try {
        // 1. Positive probe via env check
        const okEnv = await runCli(
          ['project', 'env', 'check',
            '--env',
            'production',
            '--dir',
            dir,
            '--probe-telemetry',
            '--url',
            consoleSrv.url,
            '--token',
            'tok_console_test',
            '--allow-insecure-http',
            '--json',
          ],
          { cwd: dir, disableTelemetry: true },
        )
        expect(okEnv.exitCode, okEnv.stdout).toBe(EXIT_CODES.OK)
        expect(receivedQaHeader).toBe('1')
        expect(receivedQuery).toContain('utm_source=qa')
        const okEnvData = okEnv.result.envelope.data as {
          telemetry_probe: {
            ok: boolean
            console_verified: boolean
            console_qa_events_delta: number
            collect_status: number
          }
        }
        expect(okEnvData.telemetry_probe.ok).toBe(true)
        expect(okEnvData.telemetry_probe.console_verified).toBe(true)
        expect(okEnvData.telemetry_probe.console_qa_events_delta).toBe(1)
        expect(okEnvData.telemetry_probe.collect_status).toBe(200)

        // 2. Positive probe via doctor
        const okDoc = await runCli(
          [
            'doctor',
            '--scope',
            'telemetry',
            '--env',
            'production',
            '--dir',
            dir,
            '--probe-telemetry',
            '--url',
            consoleSrv.url,
            '--token',
            'tok_console_test',
            '--allow-insecure-http',
            '--json',
          ],
          { cwd: dir, disableTelemetry: true },
        )
        expect(okDoc.exitCode, okDoc.stdout).toBe(EXIT_CODES.OK)
        const okDocData = okDoc.result.envelope.data as {
          healthy: boolean
          checks: Array<{ name: string; ok: boolean }>
        }
        expect(okDocData.healthy).toBe(true)
        expect(okDocData.checks.find((c) => c.name === 'telemetry_probe')?.ok).toBe(true)

        // 3. Negative probe: site returns 200 but drops forwarding to Console
        forwardToConsole = false
        const failEnv = await runCli(
          ['project', 'env', 'check',
            '--env',
            'production',
            '--dir',
            dir,
            '--probe-telemetry',
            '--url',
            consoleSrv.url,
            '--token',
            'tok_console_test',
            '--allow-insecure-http',
            '--json',
          ],
          { cwd: dir, disableTelemetry: true },
        )
        expect(failEnv.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const failData = failEnv.result.envelope.data as {
          findings: Array<{ code: string }>
          telemetry_probe: { ok: boolean; console_verified: boolean }
        }
        expect(failData.telemetry_probe.ok).toBe(false)
        expect(failData.telemetry_probe.console_verified).toBe(false)
        expect(failData.findings.some((f) => f.code === 'TELEMETRY_PROBE_FAILED')).toBe(true)

        // 4. Rejects --probe-telemetry for --env local
        const localRes = await runCli(
          ['project', 'env', 'check', '--env', 'local', '--dir', dir, '--probe-telemetry', '--json'],
          { cwd: dir, disableTelemetry: true },
        )
        expect(localRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
        expect(localRes.result.envelope.error?.code).toBe('PROBE_TELEMETRY_NOT_SUPPORTED_FOR_LOCAL')
      } finally {
        if (prevDelay === undefined) delete process.env.AISAAS_TELEMETRY_PROBE_DELAY_MS
        else process.env.AISAAS_TELEMETRY_PROBE_DELAY_MS = prevDelay
      }
    })
  })

  describe('2. Non-invasive project adopt --tier1 & Miniflare worker/*.js warning', () => {
    it('scaffolds governance files + @aisaaskit/core+kit without rewriting worker/*.js and warns on raw Miniflare worker/*.js tests', async () => {
      const dir = makeTempDir('aisaas-tk2799-tier1-')
      mkdirSync(join(dir, 'worker'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })
      mkdirSync(join(dir, 'src', 'pages'), { recursive: true })

      const originalWorkerSrc = `export default { async fetch() { return new Response('legacy worker') } }\n`
      writeFileSync(join(dir, 'worker', 'index.js'), originalWorkerSrc, 'utf8')
      writeFileSync(join(dir, 'src', 'pages', 'index.astro'), '<h1>Legacy Astro</h1>\n', 'utf8')
      writeFileSync(
        join(dir, 'tests', 'worker.test.js'),
        `import { Miniflare } from 'miniflare'\n// runs worker/index.js directly\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify(
          {
            name: 'legacy-anglecue',
            private: true,
            scripts: { test: 'node --test tests/worker.test.js' },
            dependencies: { astro: '^4.0.0' },
            devDependencies: { miniflare: '^3.0.0' },
          },
          null,
          2,
        ) + '\n',
        'utf8',
      )

      // Dry-run plans all Tier-1 actions, writes nothing, and surfaces Miniflare warning
      const dryRes = await runCli(
        ['project', 'adopt', '--dir', dir, '--tier1', '--dry-run', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(dryRes.exitCode, dryRes.stdout).toBe(EXIT_CODES.OK)
      const dryData = dryRes.result.envelope.data as {
        tier: string
        modified_files: string[]
        warnings: string[]
        tier1_actions: Array<{ file: string; status: string }>
        detected: { miniflare_raw_worker_js_tests: { detected: boolean } }
      }
      expect(dryData.tier).toBe('tier1')
      expect(dryData.modified_files).toEqual([])
      expect(dryData.detected.miniflare_raw_worker_js_tests.detected).toBe(true)
      expect(dryData.warnings.some((w) => w.includes('Miniflare') && w.includes('bare npm imports'))).toBe(true)
      expect(dryRes.result.envelope.notices.some((n) => n.includes('Miniflare'))).toBe(true)
      expect(dryData.tier1_actions.map((a) => a.file).sort()).toEqual([
        '.aisaas/profile.yaml',
        '.gitignore',
        'aisaas.config.ts',
        'aisaas.lock',
        'package.json',
        'public/_headers',
      ])
      expect(existsSync(join(dir, 'aisaas.config.ts'))).toBe(false)

      // Apply Tier-1 non-invasively
      const applyRes = await runCli(
        ['project', 'adopt', '--dir', dir, '--tier1', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(applyRes.exitCode, applyRes.stdout).toBe(EXIT_CODES.OK)
      const applyData = applyRes.result.envelope.data as {
        modified_files: string[]
        detected: {
          has_aisaas_config: boolean
          has_profile_yaml: boolean
          has_lockfile: boolean
          has_sdk_deps: boolean
        }
      }
      expect(applyData.modified_files).toContain('aisaas.config.ts')
      expect(applyData.modified_files).toContain('.aisaas/profile.yaml')
      expect(applyData.modified_files).toContain('aisaas.lock')
      expect(applyData.modified_files).toContain('package.json')
      expect(applyData.detected.has_aisaas_config).toBe(true)
      expect(applyData.detected.has_profile_yaml).toBe(true)
      expect(applyData.detected.has_lockfile).toBe(true)
      expect(applyData.detected.has_sdk_deps).toBe(true)

      // Verify existing worker runtime was NOT modified
      expect(readFileSync(join(dir, 'worker', 'index.js'), 'utf8')).toBe(originalWorkerSrc)

      // Verify package.json kept astro + scripts and added @aisaaskit/core + @aisaaskit/kit
      const updatedPkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        scripts: Record<string, string>
        dependencies: Record<string, string>
      }
      expect(updatedPkg.scripts.test).toBe('node --test tests/worker.test.js')
      expect(updatedPkg.dependencies.astro).toBe('^4.0.0')
      expect(updatedPkg.dependencies['@aisaaskit/core']).toBeTruthy()
      expect(updatedPkg.dependencies['@aisaaskit/kit']).toBeTruthy()
    })
  })

  describe('3. skill install --skip-conflicting', () => {
    it('skips locally modified skills while still installing/updating non-conflicting skills', async () => {
      const dir = makeTempDir('aisaas-tk2799-skill-skip-')
      const initRes = await runCli(['skill', 'install', '--agent', 'codex', '--dir', dir, '--json'], {
        cwd: dir,
        disableTelemetry: true,
      })
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const allSkills = loadAvailableSkills().map((s) => s.id).sort()
      const [customA, customB, cleanTarget] = allSkills

      // Modify two skills locally and remove a third so it needs to be installed
      writeFileSync(join(dir, '.codex', 'skills', customA, 'SKILL.md'), '# custom A\n', 'utf8')
      writeFileSync(join(dir, '.codex', 'skills', customB, 'SKILL.md'), '# custom B\n', 'utf8')
      rmSync(join(dir, '.codex', 'skills', cleanTarget), { recursive: true, force: true })

      // Without --skip-conflicting: fails with exit 9 and mentions --skip-conflicting in hint
      const failRes = await runCli(['skill', 'install', '--agent', 'codex', '--dir', dir, '--json'], {
        cwd: dir,
        disableTelemetry: true,
      })
      expect(failRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
      expect(failRes.result.envelope.error?.code).toBe('SKILL_SETUP_CONFLICT')
      expect(failRes.result.envelope.error?.hint).toContain('--skip-conflicting')
      expect(existsSync(join(dir, '.codex', 'skills', cleanTarget, 'SKILL.md'))).toBe(false)

      // With --skip-conflicting: succeeds, installs cleanTarget, preserves customA & customB
      const skipRes = await runCli(
        ['skill', 'install', '--agent', 'codex', '--dir', dir, '--skip-conflicting', '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(skipRes.exitCode, skipRes.stdout).toBe(EXIT_CODES.OK)
      const skipData = skipRes.result.envelope.data as {
        installed_count: number
        skipped_conflicts_count: number
        installed: Array<{ skill_id: string }>
        skipped_conflicts: Array<{ skill_id: string }>
      }
      expect(skipData.installed_count).toBe(1)
      expect(skipData.installed[0].skill_id).toBe(cleanTarget)
      expect(skipData.skipped_conflicts_count).toBe(2)
      expect(skipData.skipped_conflicts.map((s) => s.skill_id).sort()).toEqual([customA, customB].sort())
      expect(existsSync(join(dir, '.codex', 'skills', cleanTarget, 'SKILL.md'))).toBe(true)
      expect(readFileSync(join(dir, '.codex', 'skills', customA, 'SKILL.md'), 'utf8')).toBe('# custom A\n')
      expect(readFileSync(join(dir, '.codex', 'skills', customB, 'SKILL.md'), 'utf8')).toBe('# custom B\n')
      expect(skipRes.result.envelope.notices.some((n) => n.includes('--skip-conflicting'))).toBe(true)
    })
  })

  describe('4. ops ticket show <id> and alias ops ticket get <id>', () => {
    it('supports ops ticket show and alias ops ticket get for both local and remote tickets', async () => {
      const dir = makeTempDir('aisaas-tk2799-ticket-get-')
      const createRes = await runCli(
        [
          'ops',
          'ticket',
          'create',
          '--type',
          'feature',
          '--title',
          'Inspect single ticket via get alias',
          '--priority',
          'P1',
          '--env',
          'local',
          '--dir',
          dir,
          '--json',
        ],
        { cwd: dir, disableTelemetry: true },
      )
      expect(createRes.exitCode, createRes.stdout).toBe(EXIT_CODES.OK)
      const ticketId = (createRes.result.envelope.data as { ticket: { ticket_id: string } }).ticket
        .ticket_id

      const showRes = await runCli(
        ['ops', 'ticket', 'show', ticketId, '--env', 'local', '--dir', dir, '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(showRes.exitCode).toBe(EXIT_CODES.OK)

      const getRes = await runCli(
        ['ops', 'ticket', 'get', ticketId, '--env', 'local', '--dir', dir, '--json'],
        { cwd: dir, disableTelemetry: true },
      )
      expect(getRes.exitCode, getRes.stdout).toBe(EXIT_CODES.OK)
      expect(getRes.result.envelope.command_id).toBe('ops.ticket.show')
      expect((getRes.result.envelope.data as { ticket: { ticket_id: string } }).ticket.ticket_id).toBe(
        ticketId,
      )

      // Remote ticket inspection via ops ticket get
      const remoteSrv = await startHttpServer((req, res) => {
        if (req.method === 'GET' && req.url === '/v1/control/tickets/TK-REMOTE-42/context') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ticket: { ticket_id: 'TK-REMOTE-42', title: 'Remote ticket', status: 'ready' },
              latest_handoff: null,
              threads: [{ comment_id: 'c1', body: 'Initial dispatch' }],
              memories: [],
            }),
          )
          return
        }
        res.writeHead(404)
        res.end()
      })

      const remoteGet = await runCli(
        [
          'ops',
          'ticket',
          'get',
          'TK-REMOTE-42',
          '--env',
          'production',
          '--url',
          remoteSrv.url,
          '--token',
          'tok_remote_test',
          '--allow-insecure-http',
          '--json',
        ],
        { cwd: dir, disableTelemetry: true },
      )
      expect(remoteGet.exitCode, remoteGet.stdout).toBe(EXIT_CODES.OK)
      expect(remoteGet.result.envelope.command_id).toBe('ops.ticket.show')
      const remoteData = remoteGet.result.envelope.data as {
        ticket: { ticket_id: string; title: string }
        threads: Array<{ comment_id: string }>
      }
      expect(remoteData.ticket.ticket_id).toBe('TK-REMOTE-42')
      expect(remoteData.threads).toHaveLength(1)
    })
  })
})
