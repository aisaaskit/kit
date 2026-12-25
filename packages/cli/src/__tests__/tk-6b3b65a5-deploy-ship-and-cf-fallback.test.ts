import { execSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/core/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isCloudflareAuthFailure,
  runWranglerWithAuthFallback,
} from '../core/wrangler.js'
import { runCli } from '../index.js'
import { isTransientRemoteD1QueryError } from '../services/db.js'
import { isTransientWranglerDeployError } from '../services/deploy.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

async function createInitializedGitApp(appName = 'ship-sample-app'): Promise<string> {
  const root = makeTempDir('aisaas-ship-app-')
  const appDir = join(root, appName)
  const initRes = await runCli(['project', 'init', appName, '--dir', appDir, '--json'])
  expect(initRes.exitCode).toBe(EXIT_CODES.OK)

  // Replace placeholder sandbox D1 ID so env check is non-preview
  const cfgPath = join(appDir, 'wrangler.jsonc')
  writeFileSync(
    cfgPath,
    readFileSync(cfgPath, 'utf8').replace(
      `sandbox-${appName}-d1`,
      '12345678-aaaa-bbbb-cccc-1234567890ab',
    ),
    'utf8',
  )

  // Ensure dist/ has public/ assets + built index.html + JS asset for build proof & deploy verify
  mkdirSync(join(appDir, 'dist', 'assets'), { recursive: true })
  if (existsSync(join(appDir, 'public'))) {
    cpSync(join(appDir, 'public'), join(appDir, 'dist'), { recursive: true })
  }
  writeFileSync(
    join(appDir, 'dist', 'assets', 'app-abc12345.js'),
    'console.log("ship sample app");\n',
    'utf8',
  )
  writeFileSync(
    join(appDir, 'dist', 'index.html'),
    '<!doctype html><html lang="en"><head><title>Ship Sample App</title><script type="module" src="/assets/app-abc12345.js"></script></head><body><h1>Ship Sample App</h1></body></html>\n',
    'utf8',
  )

  execSync(
    'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m fixture',
    { cwd: appDir, stdio: 'ignore' },
  )
  return appDir
}

function buildHealthyHtml(origin: string): string {
  const words = Array.from(
    { length: 75 },
    (_, i) => `structured-verification-token-${i + 1}`,
  ).join(' ')
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Ship Sample App — Verified Sandbox</title>
  <meta name="description" content="Verified sandbox deployment for composite deploy ship pipeline testing." />
  <meta name="robots" content="noindex, nofollow" />
  <link rel="canonical" href="${origin}/" />
  <link rel="icon" href="/favicon.svg" />
  <script type="module" src="/assets/app-abc12345.js"></script>
</head>
<body>
  <main>
    <h1>Ship Sample App</h1>
    <p>${words}</p>
  </main>
</body>
</html>`
}

describe('TK-6b3b65a55864: deploy ship composite pipeline & Cloudflare 10000/9109 OAuth fallback', () => {
  it('recognizes Cloudflare permission error 9109 and silently falls back to Wrangler OAuth without CLOUDFLARE_API_TOKEN', () => {
    expect(isCloudflareAuthFailure('Authentication error [code: 10000]')).toBe(true)
    expect(
      isCloudflareAuthFailure(
        'A request to the Cloudflare API failed. Unauthorized to access requested resource. [code: 9109]',
      ),
    ).toBe(true)
    expect(isCloudflareAuthFailure('Error: code: 9109')).toBe(true)
    expect(isCloudflareAuthFailure('Token does not have permission to access D1')).toBe(true)
    expect(isCloudflareAuthFailure('API token requires the following permissions')).toBe(true)
    expect(isCloudflareAuthFailure('Insufficient permissions for Workers Scripts')).toBe(true)

    expect(isTransientWranglerDeployError('Unauthorized to access requested resource [code: 9109]')).toBe(false)
    expect(isTransientRemoteD1QueryError('Unauthorized to access requested resource [code: 9109]')).toBe(false)

    const workDir = makeTempDir('aisaas-cf-9109-')
    const fakeHomeWithOAuth = makeTempDir('aisaas-home-oauth-')
    const fakeHomeNoOAuth = makeTempDir('aisaas-home-no-oauth-')
    mkdirSync(join(fakeHomeWithOAuth, '.wrangler', 'config'), { recursive: true })
    writeFileSync(
      join(fakeHomeWithOAuth, '.wrangler', 'config', 'default.toml'),
      'oauth_token = "mock-oauth"\n',
      'utf8',
    )

    const mockBin = join(workDir, 'mock-wrangler-9109.sh')
    writeFileSync(
      mockBin,
      `#!/usr/bin/env bash
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "Unauthorized to access requested resource [code: 9109]" >&2
  exit 1
fi
echo "wrangler-oauth-ok"
exit 0
`,
      'utf8',
    )
    chmodSync(mockBin, 0o755)

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_WRANGLER_BIN = mockBin

      const retried = runWranglerWithAuthFallback(['deploy'], {
        cwd: workDir,
        homeDir: fakeHomeWithOAuth,
        env: { ...process.env, CLOUDFLARE_API_TOKEN: 'scoped-token-missing-perms' },
      })
      expect(retried.status).toBe(0)
      expect(retried.retriedWithoutApiToken).toBe(true)
      expect(retried.stdout.trim()).toBe('wrangler-oauth-ok')
      expect(retried.stderr.trim()).toBe('')

      const noRetry = runWranglerWithAuthFallback(['deploy'], {
        cwd: workDir,
        homeDir: fakeHomeNoOAuth,
        env: { ...process.env, CLOUDFLARE_API_TOKEN: 'scoped-token-missing-perms' },
      })
      expect(noRetry.status).toBe(1)
      expect(noRetry.retriedWithoutApiToken).toBe(false)
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  })

  it('exposes deploy.ship in progressive schema discovery', async () => {
    const domainRes = await runCli(['schema', 'deploy', '--json'])
    expect(domainRes.exitCode).toBe(EXIT_CODES.OK)
    const domainEnv = JSON.parse(domainRes.stdout)
    const groups = (domainEnv.data.groups as Array<{ group: string }>).map((g) => g.group)
    expect(groups).toContain('ship')

    const cmdRes = await runCli(['schema', 'deploy ship', '--compact', '--json'])
    expect(cmdRes.exitCode).toBe(EXIT_CODES.OK)
    const cmdEnv = JSON.parse(cmdRes.stdout)
    expect(cmdEnv.data.command.id).toBe('deploy.ship')
    expect(cmdEnv.data.command.path).toEqual(['deploy', 'ship'])
  })

  it('runs composite deploy ship (graph push -> plan -> push --verify -> smoke -> register) with silent 9109 OAuth fallback', async () => {
    const appDir = await createInitializedGitApp('ship-e2e-app')
    const binDir = makeTempDir('aisaas-ship-bin-')
    const fakeHome = makeTempDir('aisaas-ship-home-')
    mkdirSync(join(fakeHome, '.wrangler', 'config'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.wrangler', 'config', 'default.toml'),
      'oauth_token = "mock-oauth"\n',
      'utf8',
    )

    const consoleCalls: string[] = []
    let serveBrokenSmoke = false

    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = reqUrl.pathname

      // Mock AISaaS Console endpoints
      if (req.method === 'POST' && /^\/v1\/projects\/[^/]+\/environments\/[^/]+\/graphs$/.test(pathname)) {
        consoleCalls.push(`graph_push:${pathname}`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, graph_id: 'graph-ship-001' }))
        return
      }
      if (req.method === 'POST' && /^\/v1\/projects\/[^/]+\/environments\/[^/]+\/releases$/.test(pathname)) {
        consoleCalls.push(`release:${pathname}`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.method === 'POST' && (pathname === '/v1/control/projects' || pathname === '/v1/projects/register')) {
        consoleCalls.push(`register:${pathname}`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            project: {
              project_id: 'ship-e2e-app',
              name: 'ship-e2e-app',
              env: 'sandbox',
            },
          }),
        )
        return
      }
      if (req.method === 'POST' && /\/sdk-heartbeat$/.test(pathname)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      // Mock live deployed site endpoints
      if (pathname === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (pathname === '/assets/app-abc12345.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' })
        res.end('console.log("ship sample app");\n')
        return
      }
      if (pathname === '/favicon.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' })
        res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>')
        return
      }
      if (pathname === '/') {
        if (serveBrokenSmoke && reqUrl.searchParams.get('utm_source') === 'qa') {
          res.writeHead(500, { 'content-type': 'text/html' })
          res.end('<html><body>Internal Error</body></html>')
          return
        }
        const addr = server.address() as { port: number }
        const origin = `http://127.0.0.1:${addr.port}`
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(buildHealthyHtml(origin))
        return
      }

      res.writeHead(404)
      res.end('Not found')
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as { port: number }).port
    const mockOrigin = `http://127.0.0.1:${port}`

    // Mock wrangler: returns 9109 when CLOUDFLARE_API_TOKEN is set, succeeds via OAuth fallback
    const wranglerBin = join(binDir, 'wrangler-ship-9109.sh')
    writeFileSync(
      wranglerBin,
      `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "Unauthorized to access requested resource [code: 9109]" >&2
  exit 1
fi
echo "Uploaded ship-e2e-app-sandbox (0.80 sec)"
echo "Deployed ship-e2e-app-sandbox triggers (0.15 sec)"
echo "  ${mockOrigin}"
echo "Current Version ID: 99999999-bbbb-cccc-dddd-1234567890ef"
`,
      'utf8',
    )
    chmodSync(wranglerBin, 0o755)

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevCf = process.env.CLOUDFLARE_API_TOKEN
    const prevHome = process.env.HOME
    try {
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = wranglerBin
      process.env.CLOUDFLARE_API_TOKEN = 'stale-scoped-token-triggers-9109'
      process.env.HOME = fakeHome

      // 1. Dry-run executes graph_push(dry_run) -> plan -> push(dry_run) -> smoke(skipped) -> register(dry_run)
      const dryRes = await runCli([
        'deploy',
        'ship',
        '--project',
        'ship-e2e-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--dry-run',
        '--json',
      ])
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const dryEnv = JSON.parse(dryRes.stdout)
      expect(dryEnv.ok).toBe(true)
      expect(dryEnv.data.dry_run).toBe(true)
      expect(dryEnv.data.shipped).toBe(false)
      expect(dryEnv.data.plan_id).toMatch(/^plan-sandbox-/)
      expect(dryEnv.data.steps.map((s: { step: string; status: string }) => `${s.step}:${s.status}`)).toEqual([
        'graph_push:dry_run',
        'plan:dry_run',
        'push:dry_run',
        'smoke:skipped',
        'register:dry_run',
      ])
      expect(consoleCalls).toEqual([])

      // 2. Full composite ship succeeds end-to-end with silent 9109 OAuth fallback
      const shipRes = await runCli([
        'deploy',
        'ship',
        '--project',
        'ship-e2e-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        mockOrigin,
        '--url',
        mockOrigin,
        '--token',
        'test-console-token',
        '--allow-insecure-http',
        '--json',
      ])
      const shipEnv = JSON.parse(shipRes.stdout)
      expect(shipEnv.error ?? null).toBeNull()
      expect(shipRes.exitCode).toBe(EXIT_CODES.OK)
      expect(shipEnv.ok).toBe(true)
      expect(shipEnv.verdict).toBe('passed')
      expect(shipEnv.data.shipped).toBe(true)
      expect(shipEnv.data.failed_step).toBeNull()
      expect(shipEnv.data.retried_without_api_token).toBe(true)
      expect(shipEnv.data.plan_id).toMatch(/^plan-sandbox-/)
      expect(shipEnv.data.release_id).toMatch(/^rel-sandbox-/)
      expect(shipEnv.data.provider_version_id).toBe('99999999-bbbb-cccc-dddd-1234567890ef')
      expect(shipEnv.data.deployed_url).toBe(mockOrigin)
      expect(shipEnv.data.steps.map((s: { step: string; status: string }) => `${s.step}:${s.status}`)).toEqual([
        'graph_push:passed',
        'plan:passed',
        'push:passed',
        'smoke:passed',
        'register:passed',
      ])
      expect(consoleCalls.some((c) => c.startsWith('graph_push:'))).toBe(true)
      expect(consoleCalls.some((c) => c.startsWith('register:'))).toBe(true)

      // 3. Fail-closed at smoke: stops before register when qa smoke fails
      consoleCalls.length = 0
      serveBrokenSmoke = true
      const failSmokeRes = await runCli([
        'deploy',
        'ship',
        '--project',
        'ship-e2e-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        mockOrigin,
        '--url',
        mockOrigin,
        '--token',
        'test-console-token',
        '--allow-insecure-http',
        '--json',
      ])
      expect(failSmokeRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const failSmokeEnv = JSON.parse(failSmokeRes.stdout)
      expect(failSmokeEnv.ok).toBe(false)
      expect(failSmokeEnv.data.shipped).toBe(false)
      expect(failSmokeEnv.data.failed_step).toBe('smoke')
      expect(failSmokeEnv.data.steps.map((s: { step: string; status: string }) => `${s.step}:${s.status}`)).toEqual([
        'graph_push:passed',
        'plan:passed',
        'push:passed',
        'smoke:failed',
      ])
      expect(consoleCalls.some((c) => c.startsWith('register:'))).toBe(false)

      // 4. Production approval guard fails fast before running any stage
      const prodBlocked = await runCli([
        'deploy',
        'ship',
        '--project',
        'ship-e2e-app',
        '--env',
        'production',
        '--dir',
        appDir,
        '--yes',
        '--json',
      ])
      expect(prodBlocked.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(JSON.parse(prodBlocked.stdout).error.code).toBe('PRODUCTION_APPROVAL_REQUIRED')
    } finally {
      server.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevCf === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevCf
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
    }
  }, 20_000)
})
