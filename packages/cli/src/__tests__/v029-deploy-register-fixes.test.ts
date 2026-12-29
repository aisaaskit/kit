import { execSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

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

async function initTemplateApp(name: string, template: 'tool-first' | 'game-portal' = 'tool-first'): Promise<string> {
  const root = makeTempDir(`aisaas-v029-${template}-`)
  const appDir = join(root, name.toLowerCase().replace(/[^a-z0-9]+/g, '-'))
  const res = await runCli(['project', 'init', name, '--template', template, '--dir', appDir, '--json'])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

function prepareDeployableGitRepo(appDir: string): string {
  mkdirSync(join(appDir, 'dist'), { recursive: true })
  writeFileSync(join(appDir, 'dist', 'index.html'), '<h1>Ready</h1>', 'utf8')
  const cfg = join(appDir, 'wrangler.jsonc')
  writeFileSync(
    cfg,
    readFileSync(cfg, 'utf8').replace(/sandbox-[a-z0-9-]+-d1/, '12345678-aaaa-bbbb-cccc-1234567890ab'),
    'utf8',
  )
  execSync(
    'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m fixture',
    { cwd: appDir, stdio: 'ignore' },
  )
  const binDir = makeTempDir('aisaas-v029-wrangler-')
  const okBin = join(binDir, 'wrangler-ok.sh')
  writeFileSync(
    okBin,
    `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then cp server/index.ts "$4/index.js"; exit 0; fi
echo "Uploaded fixture-sandbox (1.00 sec)"
echo "  https://fixture-sandbox.workers.dev"
echo "Current Version ID: 12345678-aaaa-bbbb-cccc-1234567890ab"
`,
    { mode: 0o755 },
  )
  chmodSync(okBin, 0o755)
  return okBin
}

describe('v0.2.9 P1 deploy, graph push, and app register fixes', () => {
  describe('TK-6bb63edb1e5f: deploy verify / deploy push --verify probes homepage / static assets with propagation retry', () => {
    it('retries homepage / on transient 404/524 propagation responses until 200 and reports health_ok + assets_ready', async () => {
      let homeAttempts = 0
      let homeStatuses = [404, 404, 200]
      let healthHits = 0
      const server = createServer((req, res) => {
        if (req.url === '/api/health') {
          healthHits += 1
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (req.url === '/') {
          const status = homeStatuses[Math.min(homeAttempts, homeStatuses.length - 1)]
          homeAttempts += 1
          res.statusCode = status
          res.setHeader('Content-Type', status === 200 ? 'text/html' : 'text/plain')
          res.end(status === 200 ? '<!doctype html><h1>FeedFinch</h1>' : 'Propagating')
          return
        }
        res.statusCode = 404
        res.end('Not Found')
      })
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
      const port = (server.address() as { port: number }).port
      const mockBaseUrl = `http://127.0.0.1:${port}`

      const appDir = await initTemplateApp('FeedFinch')
      const okBin = prepareDeployableGitRepo(appDir)

      const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
      const prevBin = process.env.AISAAS_WRANGLER_BIN
      const prevMax = process.env.AISAAS_VERIFY_MAX_ATTEMPTS
      try {
        process.env.AISAAS_WRANGLER_BIN = okBin
        process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
        process.env.AISAAS_VERIFY_MAX_ATTEMPTS = '4'

        const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
        expect(planRes.exitCode).toBe(EXIT_CODES.OK)
        const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id

        // 1. deploy push --verify waits through two 404s on / until attempt 3 returns 200
        const pushRes = await runCli([
          'project', 'deploy',
          'push',
          '--env',
          'sandbox',
          '--plan',
          planId,
          '--verify',
          '--site-url',
          mockBaseUrl,
          '--dir',
          appDir,
          '--json',
        ])
        expect(pushRes.exitCode).toBe(EXIT_CODES.OK)
        const pushEnv = JSON.parse(pushRes.stdout) as {
          notices: string[]
          data: {
            deployed: boolean
            verification: {
              verified: boolean
              health_ok: boolean
              assets_ready: boolean
              homepage_ok: boolean
              homepage_status: number | null
              health_check: { ok: boolean; status: number; attempts: number }
              homepage_check: { ok: boolean; status: number; attempts: number; url: string }
            }
          }
        }
        expect(pushEnv.data.deployed).toBe(true)
        expect(pushEnv.data.verification.verified).toBe(true)
        expect(pushEnv.data.verification.health_ok).toBe(true)
        expect(pushEnv.data.verification.assets_ready).toBe(true)
        expect(pushEnv.data.verification.homepage_ok).toBe(true)
        expect(pushEnv.data.verification.homepage_status).toBe(200)
        expect(pushEnv.data.verification.homepage_check.attempts).toBe(3)
        expect(pushEnv.data.verification.homepage_check.url).toBe(`${mockBaseUrl}/`)
        expect(pushEnv.notices.some((n) => n.includes('attempt 3/4'))).toBe(true)
        expect(healthHits).toBe(1)
        expect(homeAttempts).toBe(3)

        // 2. Also retries Cloudflare 524 timeout on homepage /
        homeAttempts = 0
        homeStatuses = [524, 200]
        const verify524 = await runCli([
          'project', 'deploy',
          'verify',
          '--env',
          'sandbox',
          '--site-url',
          mockBaseUrl,
          '--dir',
          appDir,
          '--json',
        ])
        expect(verify524.exitCode).toBe(EXIT_CODES.OK)
        const verify524Data = JSON.parse(verify524.stdout).data as {
          verified: boolean
          health_ok: boolean
          assets_ready: boolean
          homepage_status: number
          homepage_check: { attempts: number }
        }
        expect(verify524Data.verified).toBe(true)
        expect(verify524Data.health_ok).toBe(true)
        expect(verify524Data.assets_ready).toBe(true)
        expect(verify524Data.homepage_status).toBe(200)
        expect(verify524Data.homepage_check.attempts).toBe(2)

        // 3. Persistent 404 on homepage / FAILS verification even when /api/health returns 200
        homeAttempts = 0
        homeStatuses = [404, 404, 404, 404]
        const verifyFail = await runCli([
          'project', 'deploy',
          'verify',
          '--env',
          'sandbox',
          '--site-url',
          mockBaseUrl,
          '--dir',
          appDir,
          '--json',
        ])
        expect(verifyFail.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const verifyFailEnv = JSON.parse(verifyFail.stdout) as {
          error: { code: string }
          data: {
            verified: boolean
            health_ok: boolean
            assets_ready: boolean
            homepage_ok: boolean
            homepage_status: number | null
            homepage_check: { ok: boolean; status: number; attempts: number }
          }
        }
        expect(verifyFailEnv.error.code).toBe('DEPLOY_VERIFY_FAILED')
        expect(verifyFailEnv.data.verified).toBe(false)
        expect(verifyFailEnv.data.health_ok).toBe(true)
        expect(verifyFailEnv.data.assets_ready).toBe(false)
        expect(verifyFailEnv.data.homepage_ok).toBe(false)
        expect(verifyFailEnv.data.homepage_status).toBe(404)
        expect(verifyFailEnv.data.homepage_check.attempts).toBe(4)
      } finally {
        server.close()
        if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
        else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
        if (prevMax === undefined) delete process.env.AISAAS_VERIFY_MAX_ATTEMPTS
        else process.env.AISAAS_VERIFY_MAX_ATTEMPTS = prevMax
      }
    }, 15_000)

    it('skips homepage probe when /api/health fails and sets health_ok=false, assets_ready=false, homepage_check=null', async () => {
      let homeHits = 0
      const server = createServer((req, res) => {
        if (req.url === '/api/health') {
          res.statusCode = 503
          res.end('Service Unavailable')
          return
        }
        if (req.url === '/') {
          homeHits += 1
          res.statusCode = 200
          res.end('ok')
          return
        }
        res.statusCode = 404
        res.end('Not Found')
      })
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
      const port = (server.address() as { port: number }).port
      const mockBaseUrl = `http://127.0.0.1:${port}`

      const appDir = await initTemplateApp('Unhealthy App')
      try {
        const res = await runCli([
          'project', 'deploy',
          'verify',
          '--env',
          'sandbox',
          '--site-url',
          mockBaseUrl,
          '--dir',
          appDir,
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        const data = JSON.parse(res.stdout).data as {
          verified: boolean
          health_ok: boolean
          assets_ready: boolean
          homepage_ok: boolean
          homepage_status: number | null
          homepage_check: unknown
        }
        expect(data.verified).toBe(false)
        expect(data.health_ok).toBe(false)
        expect(data.assets_ready).toBe(false)
        expect(data.homepage_ok).toBe(false)
        expect(data.homepage_status).toBeNull()
        expect(data.homepage_check).toBeNull()
        expect(homeHits).toBe(0)
      } finally {
        server.close()
      }
    })
  })

  describe('TK-334911d36321: app graph push leaves tracked .aisaas/graph.json clean and writes .aisaas/state/graph-last-push.json', () => {
    it('does not mutate tracked .aisaas/graph.json on push and writes pushed snapshot with commit_sha under .aisaas/state/', async () => {
      const appDir = await initTemplateApp('Clean Graph Push')

      // Force-track .aisaas/graph.json at commit 1, then advance HEAD to commit 2 so commit_sha changes
      const graphPath = join(appDir, '.aisaas', 'graph.json')
      expect(existsSync(graphPath)).toBe(true)
      const originalGraphContent = readFileSync(graphPath, 'utf8')

      execSync(
        'git init -b main && git add . && git add -f .aisaas/graph.json && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m "initial"',
        { cwd: appDir, stdio: 'ignore' },
      )
      writeFileSync(join(appDir, 'README.md'), '# Updated\n', 'utf8')
      execSync(
        'git add README.md && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m "second commit"',
        { cwd: appDir, stdio: 'ignore' },
      )
      const headSha = execSync('git rev-parse HEAD', { cwd: appDir, encoding: 'utf8' }).trim()
      expect(originalGraphContent).not.toContain(headSha)

      const pushedBodies: Array<Record<string, unknown>> = []
      const server = createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          if (req.url?.includes('/graphs')) {
            pushedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
            res.statusCode = 200
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ ok: true, graph_id: 'graph-clean-123' }))
            return
          }
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
        })
      })
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
      const port = (server.address() as { port: number }).port
      const mockDashboardUrl = `http://127.0.0.1:${port}`

      try {
        const pushRes = await runCli([
          'project',
          'graph',
          'push',
          '--env',
          'sandbox',
          '--dir',
          appDir,
          '--url',
          mockDashboardUrl,
          '--token',
          'tok-test',
          '--json',
        ])
        expect(pushRes.exitCode).toBe(EXIT_CODES.OK)
        const pushData = JSON.parse(pushRes.stdout).data as {
          pushed: boolean
          commit_sha: string
          snapshot_path: string
          graph_id: string
        }
        expect(pushData.pushed).toBe(true)
        expect(pushData.graph_id).toBe('graph-clean-123')
        expect(pushData.commit_sha).toBe(headSha)
        expect(pushData.snapshot_path).toBe('.aisaas/state/graph-last-push.json')
        expect(pushedBodies).toHaveLength(1)
        expect(pushedBodies[0]?.commit_sha).toBe(headSha)

        // Tracked .aisaas/graph.json MUST remain untouched and git working tree completely clean!
        expect(readFileSync(graphPath, 'utf8')).toBe(originalGraphContent)
        const gitStatus = execSync('git status --porcelain', { cwd: appDir, encoding: 'utf8' }).trim()
        expect(gitStatus).toBe('')

        // Pushed snapshot with commit_sha lives under ignored .aisaas/state/graph-last-push.json
        const lastPushFile = join(appDir, '.aisaas', 'state', 'graph-last-push.json')
        expect(existsSync(lastPushFile)).toBe(true)
        const savedSnapshot = JSON.parse(readFileSync(lastPushFile, 'utf8')) as { commit_sha: string; project_id: string }
        expect(savedSnapshot.commit_sha).toBe(headSha)
        expect(savedSnapshot.project_id).toBe('clean-graph-push')
      } finally {
        server.close()
      }
    })

    it('ignores .aisaas/graph.json in tool-first and game-portal template gitignore files', async () => {
      const repoRoot = resolve(__dirname, '..', '..', '..', '..')
      for (const rel of [
        'templates/tool-first/.gitignore',
        'templates/tool-first/gitignore.template',
        'templates/game-portal/.gitignore',
        'templates/game-portal/gitignore.template',
      ]) {
        const content = readFileSync(join(repoRoot, rel), 'utf8')
        expect(content, rel).toContain('.aisaas/graph.json')
      }

      const toolApp = await initTemplateApp('Gitignore Tool', 'tool-first')
      const gameApp = await initTemplateApp('Gitignore Game', 'game-portal')
      expect(readFileSync(join(toolApp, '.gitignore'), 'utf8')).toContain('.aisaas/graph.json')
      expect(readFileSync(join(gameApp, '.gitignore'), 'utf8')).toContain('.aisaas/graph.json')
    })
  })

  describe('TK-ea0a9e37edb0 & TK-f8dad98f6497: app register derives journey/first_value/paid_outcome and surfaces canonical site_type mapping', () => {
    it('auto-derives journey, first_value, and paid_outcome from scaffolded project funnels without --file', async () => {
      const fakeHome = makeTempDir('aisaas-reg-home-1-')
      const appDir = await initTemplateApp('Tool Funnel App', 'tool-first')

      const receivedBodies: Array<Record<string, unknown>> = []
      const server = createServer((req, res) => {
        if (req.method === 'GET') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true, projects: [] }))
          return
        }
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8').trim()
          const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
          receivedBodies.push(body)
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              project: {
                project_id: body.project_id,
                site_type: body.site_type,
                journey: body.journey,
                first_value: body.first_value,
                paid_outcome: body.paid_outcome,
              },
            }),
          )
        })
      })
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
      const port = (server.address() as { port: number }).port
      const mockDashboardUrl = `http://127.0.0.1:${port}`

      const prevHome = process.env.HOME
      try {
        process.env.HOME = fakeHome
        const res = await runCli([
          'project',
          'register',
          '--env',
          'sandbox',
          '--dir',
          appDir,
          '--url',
          mockDashboardUrl,
          '--token',
          'tok-reg',
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout) as {
          notices: string[]
          data: {
            registered: boolean
            site_type: string
            requested_site_type: string
            canonical_site_type: string
            journey: string[]
            first_value: string | null
            paid_outcome: string | null
          }
        }
        expect(env.data.registered).toBe(true)
        expect(env.data.journey).toEqual([
          'page_engaged',
          'tool_started',
          'tool_generated',
          'signed_in',
          'upgrade_intent',
          'demo_paid',
          'csv_exported',
        ])
        expect(env.data.first_value).toBe('tool_generated')
        expect(env.data.paid_outcome).toBe('demo_paid')
        expect(env.data.site_type).toBe('tool')
        expect(env.data.requested_site_type).toBe('tool')
        expect(env.data.canonical_site_type).toBe('tool')
        expect(env.notices).toEqual([])

        expect(receivedBodies).toHaveLength(1)
        expect(receivedBodies[0].journey).toEqual(env.data.journey)
        expect(receivedBodies[0].first_value).toBe('tool_generated')
        expect(receivedBodies[0].paid_outcome).toBe('demo_paid')
      } finally {
        server.close()
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
      }
    })

    it('derives journey/first_value/paid_outcome from shared/tracking.ts funnels, respects --file overrides, and warns when journey is empty', async () => {
      // 1. Project with funnels declared only in shared/tracking.ts (no profile.yaml)
      const trackingOnlyDir = makeTempDir('aisaas-reg-tracking-only-')
      mkdirSync(join(trackingOnlyDir, 'shared'), { recursive: true })
      writeFileSync(
        join(trackingOnlyDir, 'aisaas.config.ts'),
        `export default { projectId: 'audit-bot', domain: 'auditbot.example.com' }\n`,
        'utf8',
      )
      writeFileSync(
        join(trackingOnlyDir, 'shared', 'tracking.ts'),
        `export const tracking = {
  events: {
    page_view: { source: 'client', passive: true, destinations: ['first_party'] },
    page_engaged: { source: 'client', passive: false, destinations: ['first_party'] },
    analysis_completed: { source: 'server', passive: false, destinations: ['first_party'] },
    checkout_completed: { source: 'server', passive: false, destinations: ['first_party'] },
  },
  funnels: {
    primary_activation: {
      steps: ['page_view', 'page_engaged', 'analysis_completed', 'checkout_completed'],
    },
  },
}
`,
        'utf8',
      )

      const dryDerived = await runCli([
        'project',
        'register',
        '--env',
        'sandbox',
        '--dir',
        trackingOnlyDir,
        '--dry-run',
        '--json',
      ])
      expect(dryDerived.exitCode).toBe(EXIT_CODES.OK)
      const dryDerivedEnv = JSON.parse(dryDerived.stdout) as {
        notices: string[]
        data: {
          journey: string[]
          first_value: string | null
          paid_outcome: string | null
          payload: Record<string, unknown>
        }
      }
      expect(dryDerivedEnv.data.journey).toEqual([
        'page_view',
        'page_engaged',
        'analysis_completed',
        'checkout_completed',
      ])
      expect(dryDerivedEnv.data.first_value).toBe('analysis_completed')
      expect(dryDerivedEnv.data.paid_outcome).toBe('checkout_completed')
      expect(dryDerivedEnv.data.payload.primary_funnel_id).toBe('primary_activation')
      expect(dryDerivedEnv.notices).toEqual([])

      // 2. Explicit --file overrides derived values
      const manifestPath = join(trackingOnlyDir, 'register-manifest.json')
      writeFileSync(
        manifestPath,
        JSON.stringify({
          journey: ['custom_entry', 'custom_value', 'custom_paid'],
          first_value: 'custom_value',
          paid_outcome: 'custom_paid',
        }),
        'utf8',
      )
      const dryOverride = await runCli([
        'project',
        'register',
        '--env',
        'sandbox',
        '--dir',
        trackingOnlyDir,
        '--file',
        manifestPath,
        '--dry-run',
        '--json',
      ])
      expect(dryOverride.exitCode).toBe(EXIT_CODES.OK)
      const dryOverrideData = JSON.parse(dryOverride.stdout).data as {
        journey: string[]
        first_value: string | null
        paid_outcome: string | null
        payload: Record<string, unknown>
      }
      expect(dryOverrideData.journey).toEqual(['custom_entry', 'custom_value', 'custom_paid'])
      expect(dryOverrideData.first_value).toBe('custom_value')
      expect(dryOverrideData.paid_outcome).toBe('custom_paid')
      expect(dryOverrideData.payload.journey).toEqual(['custom_entry', 'custom_value', 'custom_paid'])

      // 3. Empty directory with no funnels emits clear warning notice about empty journey & growth funnel
      const emptyDir = makeTempDir('aisaas-reg-empty-')
      const dryEmpty = await runCli([
        'project',
        'register',
        'bare-app',
        '--domain',
        'bare.example.com',
        '--env',
        'sandbox',
        '--dir',
        emptyDir,
        '--dry-run',
        '--json',
      ])
      expect(dryEmpty.exitCode).toBe(EXIT_CODES.OK)
      const dryEmptyEnv = JSON.parse(dryEmpty.stdout) as {
        notices: string[]
        data: { journey: string[]; first_value: string | null; paid_outcome: string | null }
      }
      expect(dryEmptyEnv.data.journey).toEqual([])
      expect(dryEmptyEnv.data.first_value).toBeNull()
      expect(dryEmptyEnv.data.paid_outcome).toBeNull()
      expect(
        dryEmptyEnv.notices.some((n) => n.includes('journey') && n.includes('growth funnel')),
      ).toBe(true)
    })

    it('aligns data.site_type with canonical project.site_type, exposes requested_site_type & canonical_site_type, and emits mapping notice', async () => {
      const fakeHome = makeTempDir('aisaas-reg-home-canon-')
      const appDir = await initTemplateApp('FeedFinch App', 'tool-first')

      // Mode 1: server maps saas -> workspace directly on 200; Mode 2: server rejects saas with 400 and accepts workspace
      let rejectSaasWith400 = false
      const seenSiteTypes: string[] = []
      const server = createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          const st = String(body.site_type ?? '')
          seenSiteTypes.push(st)
          if (rejectSaasWith400 && st === 'saas') {
            res.statusCode = 400
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ detail: 'Invalid site_type: saas' }))
            return
          }
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              project: {
                project_id: body.project_id,
                site_type: st === 'saas' ? 'workspace' : st,
              },
            }),
          )
        })
      })
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
      const port = (server.address() as { port: number }).port
      const mockDashboardUrl = `http://127.0.0.1:${port}`

      const prevHome = process.env.HOME
      try {
        process.env.HOME = fakeHome

        // Case 1: Server maps saas -> workspace on 200 response
        const res1 = await runCli([
          'project',
          'register',
          '--env',
          'sandbox',
          '--dir',
          appDir,
          '--site-type',
          'saas',
          '--url',
          mockDashboardUrl,
          '--token',
          'tok-canon',
          '--json',
        ])
        expect(res1.exitCode).toBe(EXIT_CODES.OK)
        const env1 = JSON.parse(res1.stdout) as {
          notices: string[]
          data: {
            site_type: string
            requested_site_type: string
            canonical_site_type: string
            apps_file: string
            project: { site_type: string }
          }
        }
        expect(env1.data.requested_site_type).toBe('saas')
        expect(env1.data.canonical_site_type).toBe('workspace')
        expect(env1.data.site_type).toBe('workspace')
        expect(env1.data.project.site_type).toBe('workspace')
        expect(env1.notices).toContain(
          'AISaaS Console mapped requested site_type "saas" to canonical "workspace".',
        )
        const appsJson = JSON.parse(readFileSync(env1.data.apps_file, 'utf8')) as {
          apps: Record<string, { site_type: string }>
        }
        expect(appsJson.apps['feedfinch-app'].site_type).toBe('workspace')

        // Case 2: Server returns 400 for saas and CLI compat-retries with workspace
        rejectSaasWith400 = true
        seenSiteTypes.length = 0
        const res2 = await runCli([
          'project',
          'register',
          '--env',
          'sandbox',
          '--dir',
          appDir,
          '--site-type',
          'saas',
          '--url',
          mockDashboardUrl,
          '--token',
          'tok-canon',
          '--json',
        ])
        expect(res2.exitCode).toBe(EXIT_CODES.OK)
        expect(seenSiteTypes).toEqual(['saas', 'workspace'])
        const env2 = JSON.parse(res2.stdout) as {
          notices: string[]
          data: {
            site_type: string
            requested_site_type: string
            canonical_site_type: string
            project: { site_type: string }
          }
        }
        expect(env2.data.requested_site_type).toBe('saas')
        expect(env2.data.canonical_site_type).toBe('workspace')
        expect(env2.data.site_type).toBe('workspace')
        expect(env2.data.project.site_type).toBe('workspace')
        expect(env2.notices).toContain(
          'AISaaS Console mapped requested site_type "saas" to canonical "workspace".',
        )
      } finally {
        server.close()
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
      }
    })
  })
})
