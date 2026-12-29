import { execSync, spawn } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isCloudflareAuthFailure,
  runWranglerWithAuthFallback,
} from '../core/wrangler.js'
import { runCli } from '../index.js'
import { isTransientRemoteD1QueryError } from '../services/project/db.js'
import {
  acquireShipLock,
  isPidAlive,
  isTransientWranglerDeployError,
  redactShipText,
  sanitizeUrlForState,
} from '../services/project/deploy/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI_BIN_PATH = resolve(HERE, '..', '..', 'dist', 'bin.js')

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

  it('exposes project.deploy.ship in progressive schema discovery', async () => {
    const projectRes = await runCli(['schema', 'project', '--json'])
    expect(projectRes.exitCode).toBe(EXIT_CODES.OK)
    const projectEnv = JSON.parse(projectRes.stdout)
    const projectGroups = (projectEnv.data.groups as Array<{ group: string }>).map((g) => g.group)
    expect(projectGroups).toContain('deploy')

    const resourceRes = await runCli(['schema', 'project deploy', '--json'])
    expect(resourceRes.exitCode).toBe(EXIT_CODES.OK)
    const resourceEnv = JSON.parse(resourceRes.stdout)
    expect(resourceEnv.data.level).toBe('resource')
    const commandIds = (resourceEnv.data.commands as Array<{ id: string }>).map((c) => c.id)
    expect(commandIds).toContain('project.deploy.ship')

    const cmdRes = await runCli(['schema', 'project deploy ship', '--compact', '--json'])
    expect(cmdRes.exitCode).toBe(EXIT_CODES.OK)
    const cmdEnv = JSON.parse(cmdRes.stdout)
    expect(cmdEnv.data.command.id).toBe('project.deploy.ship')
    expect(cmdEnv.data.command.path).toEqual(['project', 'deploy', 'ship'])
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
        'project', 'deploy',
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
        'project', 'deploy',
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
        'project', 'deploy',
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
        'project', 'deploy',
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

interface ShipMockHarness {
  server: Server
  origin: string
  counts: { graphPush: number; release: number; register: number }
  setRegisterFailOnce: (fail: boolean) => void
  setRegisterFailAlways: (fail: boolean) => void
  close: () => void
}

async function startShipMockServer(projectId: string): Promise<ShipMockHarness> {
  const counts = { graphPush: 0, release: 0, register: 0 }
  let registerFailOnce = false
  let registerFailAlways = false

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname

    if (req.method === 'POST' && /^\/v1\/projects\/[^/]+\/environments\/[^/]+\/graphs$/.test(pathname)) {
      counts.graphPush += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, graph_id: `graph-${projectId}-${counts.graphPush}` }))
      return
    }
    if (req.method === 'POST' && /^\/v1\/projects\/[^/]+\/environments\/[^/]+\/releases$/.test(pathname)) {
      counts.release += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'POST' && (pathname === '/v1/control/projects' || pathname === '/v1/projects/register')) {
      counts.register += 1
      if (registerFailAlways || registerFailOnce) {
        registerFailOnce = false
        res.writeHead(422, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'temporary console register failure' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, project: { project_id: projectId, name: projectId, env: 'sandbox' } }))
      return
    }
    if (req.method === 'POST' && /\/sdk-heartbeat$/.test(pathname)) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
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
      const addr = server.address() as { port: number }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(buildHealthyHtml(`http://127.0.0.1:${addr.port}`))
      return
    }
    res.writeHead(404)
    res.end('Not found')
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    counts,
    setRegisterFailOnce: (v: boolean) => {
      registerFailOnce = v
    },
    setRegisterFailAlways: (v: boolean) => {
      registerFailAlways = v
    },
    close: () => server.close(),
  }
}

function createShipWranglerMock(opts: {
  binDir: string
  origin: string
  modeFile: string
  uploadCountFile: string
  messageFile: string
  readBackCountFile: string
  versionId?: string
  sleepSeconds?: string
}): string {
  const versionId = opts.versionId ?? '77777777-aaaa-bbbb-cccc-1234567890ab'
  const bin = join(opts.binDir, 'wrangler-b03.sh')
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "deploy" ] && [ "\${2:-}" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi

MODE="ok"
if [ -f "${opts.modeFile}" ]; then
  MODE="$(cat "${opts.modeFile}")"
fi

if [ "\${1:-}" = "deployments" ] && [ "\${2:-}" = "list" ]; then
  RB=0
  if [ -f "${opts.readBackCountFile}" ]; then RB="$(cat "${opts.readBackCountFile}")"; fi
  echo "$((RB + 1))" > "${opts.readBackCountFile}"
  if [ "$MODE" = "readback_unavailable" ] || [ "$MODE" = "lost_and_unavailable" ]; then
    echo "Cloudflare API unreachable [503] Authorization: Bearer cf_leak_should_redact token=raw_secret_val" >&2
    exit 1
  fi
  if [ "$MODE" = "readback_not_found" ]; then
    echo '[]'
    exit 0
  fi
  MSG=""
  if [ -f "${opts.messageFile}" ]; then MSG="$(cat "${opts.messageFile}")"; fi
  if [ -n "$MSG" ]; then
    printf '[{"id":"dep-1","created_on":"2026-12-26T10:00:00.000Z","annotations":{"workers/message":"%s"},"versions":[{"version_id":"${versionId}","percentage":100}]}]\n' "$MSG"
  else
    echo '[]'
  fi
  exit 0
fi

if [ "\${1:-}" = "deploy" ]; then
  # Extract --message value if passed
  PREV=""
  for ARG in "$@"; do
    if [ "$PREV" = "--message" ]; then
      printf '%s' "$ARG" > "${opts.messageFile}"
    fi
    PREV="$ARG"
  done
  CNT=0
  if [ -f "${opts.uploadCountFile}" ]; then CNT="$(cat "${opts.uploadCountFile}")"; fi
  echo "$((CNT + 1))" > "${opts.uploadCountFile}"
  ${opts.sleepSeconds ? `sleep ${opts.sleepSeconds}` : ''}
  if [ "$MODE" = "lost_receipt" ]; then
    echo "Uploaded worker bundle..."
    exit 0
  fi
  if [ "$MODE" = "lost_socket" ] || [ "$MODE" = "lost_and_unavailable" ]; then
    echo "✘ [ERROR] Error: socket hang up after upload" >&2
    exit 1
  fi
  echo "Uploaded ship-app-sandbox (0.20 sec)"
  echo "  ${opts.origin}"
  echo "Current Version ID: ${versionId}"
  exit 0
fi

exit 0
`,
    'utf8',
  )
  chmodSync(bin, 0o755)
  return bin
}

function readCount(filePath: string): number {
  if (!existsSync(filePath)) return 0
  return Number(readFileSync(filePath, 'utf8').trim() || '0')
}

async function runCliSubprocess(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [CLI_BIN_PATH, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => {
      stdout += String(c)
    })
    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    child.on('error', rejectPromise)
    child.on('close', (code) => {
      resolvePromise({ exitCode: code ?? 1, stdout, stderr })
    })
  })
}

describe('B03: deploy ship partial-success recovery, read-back, locking, redaction & db migrate --resume', () => {
  it('Scenario 1: push succeeds then register fails -> resume only runs register (no 2nd push) and never persists tokens', async () => {
    const appDir = await createInitializedGitApp('b03-s1-app')
    const binDir = makeTempDir('aisaas-b03-s1-')
    const modeFile = join(binDir, 'mode.txt')
    const uploadCountFile = join(binDir, 'uploads.txt')
    const messageFile = join(binDir, 'message.txt')
    const readBackCountFile = join(binDir, 'readback.txt')
    const harness = await startShipMockServer('b03-s1-app')
    const wranglerBin = createShipWranglerMock({
      binDir,
      origin: harness.origin,
      modeFile,
      uploadCountFile,
      messageFile,
      readBackCountFile,
    })

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = wranglerBin
      harness.setRegisterFailOnce(true)

      const secretConsoleToken = 'tok_super_secret_console_b03_999'
      const secretApprovalToken = 'appr_super_secret_prod_b03_888'
      const baseArgs = [
        'project',
        'deploy',
        'ship',
        '--project',
        'b03-s1-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        secretConsoleToken,
        '--approval-token',
        secretApprovalToken,
        '--allow-insecure-http',
        '--json',
      ]

      // Run 1: push succeeds, smoke succeeds, register fails
      const run1 = await runCli(baseArgs)
      expect(run1.exitCode).not.toBe(EXIT_CODES.OK)
      const env1 = JSON.parse(run1.stdout)
      expect(env1.ok).toBe(false)
      expect(env1.data.shipped).toBe(false)
      expect(env1.data.failed_step).toBe('register')
      expect(env1.data.remote_applied).toBe(true)
      expect(env1.data.operation.operation_id).toMatch(/^ship-sandbox-[a-f0-9]{12}$/)
      expect(env1.data.operation.push_state).toBe('applied')
      expect(env1.data.operation.status).toBe('in_progress')
      // Step records preserve exit_code, request_id, run_id, retryable
      const pushStep1 = env1.data.steps.find((s: { step: string }) => s.step === 'push')
      expect(pushStep1.exit_code).toBe(0)
      expect(typeof pushStep1.request_id).toBe('string')
      const regStep1 = env1.data.steps.find((s: { step: string }) => s.step === 'register')
      expect(regStep1.exit_code).not.toBe(0)
      expect(typeof regStep1.retryable).toBe('boolean')
      expect(readCount(uploadCountFile)).toBe(1)
      expect(harness.counts.graphPush).toBe(1)
      expect(harness.counts.register).toBe(1)

      // Persisted ship state must be redacted (no tokens or approval credentials)
      const statePath = join(appDir, '.aisaas', 'state', 'ship', 'sandbox.json')
      expect(existsSync(statePath)).toBe(true)
      const rawState = readFileSync(statePath, 'utf8')
      expect(rawState).not.toContain(secretConsoleToken)
      expect(rawState).not.toContain(secretApprovalToken)

      // Run 2: resume continues only register without repeating graph_push or push
      harness.setRegisterFailAlways(false)
      const run2 = await runCli([...baseArgs, '--resume', env1.data.operation.operation_id])
      expect(run2.exitCode).toBe(EXIT_CODES.OK)
      const env2 = JSON.parse(run2.stdout)
      expect(env2.ok).toBe(true)
      expect(env2.data.shipped).toBe(true)
      expect(env2.data.remote_applied).toBe(true)
      expect(env2.data.operation.operation_id).toBe(env1.data.operation.operation_id)
      expect(env2.data.operation.resumed).toBe(true)
      expect(env2.data.operation.status).toBe('completed')
      expect(readCount(uploadCountFile)).toBe(1)
      expect(harness.counts.graphPush).toBe(1)
      expect(harness.counts.register).toBe(2)
      const rawStateDone = readFileSync(statePath, 'utf8')
      expect(rawStateDone).not.toContain(secretConsoleToken)
      expect(rawStateDone).not.toContain(secretApprovalToken)
    } finally {
      harness.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 25_000)

  it('Scenario 2: push submitted with lost response -> reads back provider receipt and finishes without a 2nd push', async () => {
    const appDir = await createInitializedGitApp('b03-s2-app')
    const binDir = makeTempDir('aisaas-b03-s2-')
    const modeFile = join(binDir, 'mode.txt')
    const uploadCountFile = join(binDir, 'uploads.txt')
    const messageFile = join(binDir, 'message.txt')
    const readBackCountFile = join(binDir, 'readback.txt')
    const harness = await startShipMockServer('b03-s2-app')
    const wranglerBin = createShipWranglerMock({
      binDir,
      origin: harness.origin,
      modeFile,
      uploadCountFile,
      messageFile,
      readBackCountFile,
      versionId: '88888888-aaaa-bbbb-cccc-1234567890ef',
    })

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = wranglerBin

      // Wrangler submits upload (captures --message) then drops response (socket hang up);
      // read-back (`deployments list --json`) confirms the deployment with matching provider_message.
      writeFileSync(modeFile, 'lost_socket', 'utf8')

      const res = await runCli([
        'project', 'deploy',
        'ship',
        '--project',
        'b03-s2-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        'tok-s2',
        '--allow-insecure-http',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const env = JSON.parse(res.stdout)
      expect(env.ok).toBe(true)
      expect(env.data.shipped).toBe(true)
      expect(env.data.remote_applied).toBe(true)
      expect(env.data.provider_version_id).toBe('88888888-aaaa-bbbb-cccc-1234567890ef')
      expect(env.data.operation.read_back?.status).toBe('found')
      // Exactly 1 upload total (no blind retry or second push!), and read-back was invoked
      expect(readCount(uploadCountFile)).toBe(1)
      expect(readCount(readBackCountFile)).toBeGreaterThanOrEqual(1)
      expect(readFileSync(messageFile, 'utf8')).toBe(`aisaas-ship:${env.data.operation.operation_id}`)

      // Also verify lost_receipt (WRANGLER_RECEIPT_MISSING: exit 0 without Version ID) recovers via read-back
      writeFileSync(modeFile, 'lost_receipt', 'utf8')
      const resReceipt = await runCli([
        'project', 'deploy',
        'ship',
        '--project',
        'b03-s2-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        'tok-s2',
        '--allow-insecure-http',
        '--json',
      ])
      expect(resReceipt.exitCode).toBe(EXIT_CODES.OK)
      const envReceipt = JSON.parse(resReceipt.stdout)
      expect(envReceipt.data.shipped).toBe(true)
      expect(envReceipt.data.operation.read_back?.status).toBe('found')
      expect(readCount(uploadCountFile)).toBe(2)
    } finally {
      harness.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 25_000)

  it('Scenario 3: push response lost and read-back unavailable -> returns unknown (remote_applied: null) and blocks automatic re-submit', async () => {
    const appDir = await createInitializedGitApp('b03-s3-app')
    const binDir = makeTempDir('aisaas-b03-s3-')
    const modeFile = join(binDir, 'mode.txt')
    const uploadCountFile = join(binDir, 'uploads.txt')
    const messageFile = join(binDir, 'message.txt')
    const readBackCountFile = join(binDir, 'readback.txt')
    const harness = await startShipMockServer('b03-s3-app')
    const wranglerBin = createShipWranglerMock({
      binDir,
      origin: harness.origin,
      modeFile,
      uploadCountFile,
      messageFile,
      readBackCountFile,
      versionId: '66666666-aaaa-bbbb-cccc-1234567890ef',
    })

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = wranglerBin
      writeFileSync(modeFile, 'lost_and_unavailable', 'utf8')

      const baseArgs = [
        'project',
        'deploy',
        'ship',
        '--project',
        'b03-s3-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        'tok-s3',
        '--allow-insecure-http',
        '--json',
      ]

      // Run 1: upload response lost AND read-back fails -> outcome unknown, remote_applied: null
      const run1 = await runCli(baseArgs)
      expect(run1.exitCode).not.toBe(EXIT_CODES.OK)
      const env1 = JSON.parse(run1.stdout)
      expect(env1.ok).toBe(false)
      expect(env1.verdict).toBe('inconclusive')
      expect(env1.error.code).toBe('DEPLOY_SHIP_OUTCOME_UNKNOWN')
      expect(env1.data.shipped).toBe(false)
      expect(env1.data.remote_applied).toBeNull()
      expect(env1.data.operation.push_state).toBe('unknown')
      expect(env1.data.operation.remote_applied).toBeNull()
      expect(readCount(uploadCountFile)).toBe(1)
      // Verify read-back error text persisted to state file is redacted
      const stateRawS3 = readFileSync(join(appDir, '.aisaas', 'state', 'ship', 'sandbox.json'), 'utf8')
      expect(stateRawS3).not.toContain('cf_leak_should_redact')
      expect(stateRawS3).not.toContain('raw_secret_val')

      // Run 2: retrying while read-back is still unavailable MUST NOT re-upload
      const run2 = await runCli(baseArgs)
      expect(run2.exitCode).not.toBe(EXIT_CODES.OK)
      const env2 = JSON.parse(run2.stdout)
      expect(env2.error.code).toBe('DEPLOY_SHIP_OUTCOME_UNKNOWN')
      expect(env2.data.remote_applied).toBeNull()
      expect(readCount(uploadCountFile)).toBe(1)
      expect(readCount(readBackCountFile)).toBeGreaterThanOrEqual(2)

      // Run 3: once read-back recovers and confirms applied, resume completes with STILL 1 upload
      writeFileSync(modeFile, 'ok', 'utf8')
      const run3 = await runCli(baseArgs)
      expect(run3.exitCode).toBe(EXIT_CODES.OK)
      const env3 = JSON.parse(run3.stdout)
      expect(env3.data.shipped).toBe(true)
      expect(env3.data.remote_applied).toBe(true)
      expect(env3.data.provider_version_id).toBe('66666666-aaaa-bbbb-cccc-1234567890ef')
      expect(readCount(uploadCountFile)).toBe(1)
    } finally {
      harness.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 25_000)

  it('Scenario 4: two concurrent OS processes racing deploy ship allow only 1 external business submit (and stale locks recover)', async () => {
    const appDir = await createInitializedGitApp('b03-s4-app')
    const binDir = makeTempDir('aisaas-b03-s4-')
    const fakeHome = makeTempDir('aisaas-b03-s4-home-')
    mkdirSync(join(fakeHome, '.wrangler', 'config'), { recursive: true })
    writeFileSync(join(fakeHome, '.wrangler', 'config', 'default.toml'), 'oauth_token = "mock-oauth"\n', 'utf8')

    const modeFile = join(binDir, 'mode.txt')
    const uploadCountFile = join(binDir, 'uploads.txt')
    const messageFile = join(binDir, 'message.txt')
    const readBackCountFile = join(binDir, 'readback.txt')
    const harness = await startShipMockServer('b03-s4-app')
    const wranglerBin = createShipWranglerMock({
      binDir,
      origin: harness.origin,
      modeFile,
      uploadCountFile,
      messageFile,
      readBackCountFile,
      sleepSeconds: '0.8',
    })

    try {
      // Seed a stale lock (dead PID on same host) to confirm stale-lock takeover also works
      const lockDir = join(appDir, '.aisaas', 'state', 'ship')
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(
        join(lockDir, 'sandbox.lock'),
        JSON.stringify({ pid: 99999999, host: hostname(), started_at: '2026-01-01T00:00:00.000Z', token: 'dead' }),
        'utf8',
      )

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        AISAAS_HOME_DIR: fakeHome,
        AISAAS_NO_UPDATE_CHECK: '1',
        AISAAS_DEPLOY_FORCE_EXEC: '1',
        AISAAS_WRANGLER_BIN: wranglerBin,
      }
      const args = [
        'project',
        'deploy',
        'ship',
        '--project',
        'b03-s4-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        'tok-s4',
        '--allow-insecure-http',
        '--json',
      ]

      const [r1, r2] = await Promise.all([
        runCliSubprocess(args, childEnv, appDir),
        runCliSubprocess(args, childEnv, appDir),
      ])

      const results = [r1, r2]
      const winners = results.filter((r) => r.exitCode === EXIT_CODES.OK)
      const locked = results.filter((r) => r.exitCode === EXIT_CODES.GATE_FAILED)
      expect(winners.length).toBe(1)
      expect(locked.length).toBe(1)
      expect(JSON.parse(winners[0]!.stdout).data.shipped).toBe(true)
      expect(JSON.parse(locked[0]!.stdout).error.code).toBe('DEPLOY_SHIP_LOCKED')
      // Only ONE external upload & ONE register occurred across both processes
      expect(readCount(uploadCountFile)).toBe(1)
      expect(harness.counts.register).toBe(1)
      // Lock file is cleaned up after winner finishes
      expect(existsSync(join(lockDir, 'sandbox.lock'))).toBe(false)
    } finally {
      harness.close()
    }
  }, 30_000)

  it('Scenario 5: refuses resuming an old ship operation/plan after inputs change (and rejects env mismatch)', async () => {
    const appDir = await createInitializedGitApp('b03-s5-app')
    const binDir = makeTempDir('aisaas-b03-s5-')
    const modeFile = join(binDir, 'mode.txt')
    const uploadCountFile = join(binDir, 'uploads.txt')
    const messageFile = join(binDir, 'message.txt')
    const readBackCountFile = join(binDir, 'readback.txt')
    const harness = await startShipMockServer('b03-s5-app')
    const wranglerBin = createShipWranglerMock({
      binDir,
      origin: harness.origin,
      modeFile,
      uploadCountFile,
      messageFile,
      readBackCountFile,
    })

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = wranglerBin
      harness.setRegisterFailOnce(true)

      const baseArgs = [
        'project',
        'deploy',
        'ship',
        '--project',
        'b03-s5-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        'tok-s5',
        '--allow-insecure-http',
        '--json',
      ]

      // Run 1: push succeeds, register fails -> leaves in_progress operation op1
      const run1 = await runCli(baseArgs)
      expect(run1.exitCode).not.toBe(EXIT_CODES.OK)
      const env1 = JSON.parse(run1.stdout)
      const op1: string = env1.data.operation.operation_id
      const plan1: string = env1.data.plan_id
      expect(readCount(uploadCountFile)).toBe(1)

      // Modify inputs and commit a new HEAD
      writeFileSync(join(appDir, 'server', 'extra.ts'), 'export const changed = true\n', 'utf8')
      execSync(
        'git add -A && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m change-inputs',
        { cwd: appDir, stdio: 'ignore' },
      )

      // Attempting to resume sandbox operation against production env MUST be rejected
      const resumeWrongEnv = await runCli([
        'project', 'deploy',
        'ship',
        '--project',
        'b03-s5-app',
        '--env',
        'production',
        '--approval-token',
        'appr-env-mismatch',
        '--dir',
        appDir,
        '--resume',
        op1,
        '--json',
      ])
      expect(resumeWrongEnv.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(JSON.parse(resumeWrongEnv.stdout).error.code).toBe('SHIP_OPERATION_ENV_MISMATCH')

      // Attempting to resume old operation after inputs changed MUST be rejected with 0 external calls
      const resumeChanged = await runCli([...baseArgs, '--resume', op1])
      expect(resumeChanged.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const resumeChangedEnv = JSON.parse(resumeChanged.stdout)
      expect(resumeChangedEnv.ok).toBe(false)
      expect(resumeChangedEnv.error.code).toBe('SHIP_INPUTS_CHANGED')
      expect(readCount(uploadCountFile)).toBe(1)
      expect(harness.counts.register).toBe(1)

      // Fresh deploy ship without --resume starts a new operation & new plan (never reuses old plan1)
      const freshRun = await runCli(baseArgs)
      expect(freshRun.exitCode).toBe(EXIT_CODES.OK)
      const freshEnv = JSON.parse(freshRun.stdout)
      expect(freshEnv.data.shipped).toBe(true)
      expect(freshEnv.data.operation.operation_id).not.toBe(op1)
      expect(freshEnv.data.operation.resumed).toBe(false)
      expect(freshEnv.data.plan_id).not.toBe(plan1)
      expect(readCount(uploadCountFile)).toBe(2)

      // Corrupt / newer schema_version ship state safely blocks auto-replay instead of overwriting
      writeFileSync(
        join(appDir, '.aisaas', 'state', 'ship', 'sandbox.json'),
        JSON.stringify({ schema_version: 99, operation_id: op1 }),
        'utf8',
      )
      const corruptRun = await runCli(baseArgs)
      expect(corruptRun.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const corruptEnv = JSON.parse(corruptRun.stdout)
      expect(corruptEnv.error.code).toBe('SHIP_STATE_UNREADABLE')
      expect(corruptEnv.data.remote_applied).toBeNull()
      expect(readCount(uploadCountFile)).toBe(2)
    } finally {
      harness.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 25_000)

  it('B03 db migrate: rejects --resume probe with exit 2, corrects supports.resume declaration, and local repeat migration applies 0 new', async () => {
    const appDir = await createInitializedGitApp('b03-db-app')

    // 1. Schema accurately declares supports.resume = false and documents safe re-run
    const schemaRes = await runCli(['schema', 'project db migrate', '--compact', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const cmdSpec = JSON.parse(schemaRes.stdout).data.command
    expect(cmdSpec.supports.resume).toBe(false)
    expect(cmdSpec.summary.toLowerCase()).toContain('re-run')

    // 2. --resume probe is NOT silently ignored in --dry-run or apply mode (exits 2)
    const dryResume = await runCli([
      'project',
      'db',
      'migrate',
      '--env',
      'local',
      '--dry-run',
      '--dir',
      appDir,
      '--resume',
      'probe',
      '--json',
    ])
    expect(dryResume.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const dryResumeEnv = JSON.parse(dryResume.stdout)
    expect(dryResumeEnv.ok).toBe(false)
    expect(dryResumeEnv.error.code).toBe('RESUME_UNSUPPORTED')

    const realResume = await runCli([
      'project',
      'db',
      'migrate',
      '--env',
      'local',
      '--dir',
      appDir,
      '--resume',
      'probe',
      '--json',
    ])
    expect(realResume.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(realResume.stdout).error.code).toBe('RESUME_UNSUPPORTED')
    expect(existsSync(join(appDir, '.aisaas', 'state', 'migrations-local.json'))).toBe(false)

    // 3. Normal control: first local migrate applies pending migrations, second applies 0 new
    const run1 = await runCli(['project', 'db', 'migrate', '--env', 'local', '--dir', appDir, '--json'])
    expect(run1.exitCode).toBe(EXIT_CODES.OK)
    const data1 = JSON.parse(run1.stdout).data as { applied: string[]; applied_count: number; total_applied: number }
    expect(data1.applied_count).toBeGreaterThanOrEqual(1)
    expect(data1.total_applied).toBe(data1.applied_count)

    const run2 = await runCli(['project', 'db', 'migrate', '--env', 'local', '--dir', appDir, '--json'])
    expect(run2.exitCode).toBe(EXIT_CODES.OK)
    const data2 = JSON.parse(run2.stdout).data as { applied: string[]; applied_count: number; total_applied: number }
    expect(data2.applied).toEqual([])
    expect(data2.applied_count).toBe(0)
    expect(data2.total_applied).toBe(data1.total_applied)

    // Even if local state JSON is removed, SQLite d1_migrations prevents re-counting/re-applying
    rmSync(join(appDir, '.aisaas', 'state', 'migrations-local.json'), { force: true })
    const run3 = await runCli(['project', 'db', 'migrate', '--env', 'local', '--dir', appDir, '--json'])
    expect(run3.exitCode).toBe(EXIT_CODES.OK)
    const data3 = JSON.parse(run3.stdout).data as { applied: string[]; applied_count: number; total_applied: number }
    expect(data3.applied).toEqual([])
    expect(data3.applied_count).toBe(0)
    expect(data3.total_applied).toBe(data1.total_applied)
  }, 25_000)

  it('P0-7: acquireShipLock recovers pid=0 and expired empty/corrupt lock files via atomic rename without deadlock', async () => {
    const appDir = await createInitializedGitApp('p07-lock-app')
    const binDir = makeTempDir('aisaas-p07-')
    const modeFile = join(binDir, 'mode.txt')
    const uploadCountFile = join(binDir, 'uploads.txt')
    const messageFile = join(binDir, 'message.txt')
    const readBackCountFile = join(binDir, 'readback.txt')
    const harness = await startShipMockServer('p07-lock-app')
    const wranglerBin = createShipWranglerMock({
      binDir,
      origin: harness.origin,
      modeFile,
      uploadCountFile,
      messageFile,
      readBackCountFile,
    })

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = wranglerBin

      const lockDir = join(appDir, '.aisaas', 'state', 'ship')
      const lockPath = join(lockDir, 'sandbox.lock')
      mkdirSync(lockDir, { recursive: true })

      // 1. pid=0 lock MUST be treated as stale (not alive via process.kill(0, 0))
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 0, host: hostname(), started_at: '2026-01-01T00:00:00.000Z', token: 'zero' }),
        'utf8',
      )
      const baseArgs = [
        'project',
        'deploy',
        'ship',
        '--project',
        'p07-lock-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        'tok-p07',
        '--allow-insecure-http',
        '--json',
      ]
      const resZero = await runCli(baseArgs)
      expect(resZero.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(resZero.stdout).data.shipped).toBe(true)

      // 2. Empty/truncated lock file older than 10s TTL MUST be reclaimed instead of permanent deadlock
      writeFileSync(lockPath, '{"pid":', 'utf8')
      const oldSec = Math.floor(Date.now() / 1000) - 30
      utimesSync(lockPath, oldSec, oldSec)
      const resExpiredCorrupt = await runCli(baseArgs)
      expect(resExpiredCorrupt.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(resExpiredCorrupt.stdout).data.shipped).toBe(true)

      // 3. Fresh empty lock file (<10s old, e.g. concurrent writer mid-write) MUST still block
      writeFileSync(lockPath, '', 'utf8')
      const resFreshEmpty = await runCli(baseArgs)
      expect(resFreshEmpty.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(JSON.parse(resFreshEmpty.stdout).error.code).toBe('DEPLOY_SHIP_LOCKED')

      // 4. Direct unit checks for isPidAlive and acquireShipLock edge cases
      expect(isPidAlive(0)).toBe(false)
      expect(isPidAlive(-1)).toBe(false)
      expect(isPidAlive(NaN)).toBe(false)
      expect(isPidAlive(1.5)).toBe(false)
      expect(isPidAlive(process.pid)).toBe(true)

      const unitLockPath = join(makeTempDir('aisaas-p07-unit-'), 'sandbox.lock')
      // Foreign-host lock must NOT be reclaimed
      writeFileSync(
        unitLockPath,
        JSON.stringify({ pid: 99999999, host: 'foreign-host.invalid', started_at: '2026-01-01T00:00:00.000Z' }),
        'utf8',
      )
      const foreignLockRes = acquireShipLock(unitLockPath)
      expect(foreignLockRes.acquired).toBe(false)
      // Live same-host lock blocks, then releases cleanly
      rmSync(unitLockPath, { force: true })
      const first = acquireShipLock(unitLockPath)
      expect(first.acquired).toBe(true)
      const second = acquireShipLock(unitLockPath)
      expect(second.acquired).toBe(false)
      if (first.acquired) first.release()
      expect(existsSync(unitLockPath)).toBe(false)
    } finally {
      harness.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 25_000)

  it('P0-8: read-back applied during input-change followed by revert never triggers duplicate push, and applied-without-release blocks safely', async () => {
    const appDir = await createInitializedGitApp('p08-revert-app')
    const binDir = makeTempDir('aisaas-p08-')
    const modeFile = join(binDir, 'mode.txt')
    const uploadCountFile = join(binDir, 'uploads.txt')
    const messageFile = join(binDir, 'message.txt')
    const readBackCountFile = join(binDir, 'readback.txt')
    const harness = await startShipMockServer('p08-revert-app')
    const wranglerBin = createShipWranglerMock({
      binDir,
      origin: harness.origin,
      modeFile,
      uploadCountFile,
      messageFile,
      readBackCountFile,
      versionId: '11112222-aaaa-bbbb-cccc-1234567890ef',
    })

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = wranglerBin

      const baseArgs = [
        'project',
        'deploy',
        'ship',
        '--project',
        'p08-revert-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        'tok-p08',
        '--allow-insecure-http',
        '--json',
      ]

      // 1. Run 1: upload succeeds remotely, response lost & read-back unavailable -> push.state='unknown', release=null
      writeFileSync(modeFile, 'lost_and_unavailable', 'utf8')
      const r1 = await runCli(baseArgs)
      expect(r1.exitCode).not.toBe(EXIT_CODES.OK)
      expect(JSON.parse(r1.stdout).error.code).toBe('DEPLOY_SHIP_OUTCOME_UNKNOWN')
      expect(readCount(uploadCountFile)).toBe(1)

      // 2. Edit a local file (inputs change), restore read-back, run ship -> read-back confirms applied, returns SHIP_INPUTS_CHANGED AND persists release
      const serverFile = join(appDir, 'server', 'index.ts')
      const origServer = readFileSync(serverFile, 'utf8')
      writeFileSync(serverFile, origServer + '\n// temporary local edit\n', 'utf8')
      writeFileSync(modeFile, 'ok', 'utf8')

      const r2 = await runCli(baseArgs)
      expect(r2.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(JSON.parse(r2.stdout).error.code).toBe('SHIP_INPUTS_CHANGED')
      expect(readCount(uploadCountFile)).toBe(1)
      const statePath = join(appDir, '.aisaas', 'state', 'ship', 'sandbox.json')
      const persistedAfterR2 = JSON.parse(readFileSync(statePath, 'utf8'))
      expect(persistedAfterR2.push.state).toBe('applied')
      expect(persistedAfterR2.push.release?.provider_version_id).toBe('11112222-aaaa-bbbb-cccc-1234567890ef')

      // 3. Revert local edit so inputs match again -> ship resumes and completes with STILL 1 upload (no duplicate deploy!)
      writeFileSync(serverFile, origServer, 'utf8')
      const r3 = await runCli(baseArgs)
      expect(r3.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(r3.stdout).data.shipped).toBe(true)
      expect(readCount(uploadCountFile)).toBe(1)

      // 4. Even if state on disk has push.state='applied' with release=null, ship MUST block (never re-deploy!)
      const brokenState = JSON.parse(readFileSync(statePath, 'utf8'))
      brokenState.status = 'in_progress'
      brokenState.push.state = 'applied'
      brokenState.push.release = null
      writeFileSync(statePath, JSON.stringify(brokenState, null, 2), 'utf8')
      const r4 = await runCli(baseArgs)
      expect(r4.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(JSON.parse(r4.stdout).error.code).toBe('SHIP_STATE_UNREADABLE')
      expect(readCount(uploadCountFile)).toBe(1)
    } finally {
      harness.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 25_000)

  it('P0-9: --all-workers secondary worker failure never marks not_applied, never re-submits primary, and never marks shipped via primary-only read-back', async () => {
    const appDir = await createInitializedGitApp('p09-multi-app')
    // Add a secondary wrangler config
    writeFileSync(
      join(appDir, 'wrangler.web.toml'),
      `name = "p09-multi-web"\nmain = "server/index.ts"\ncompatibility_date = "2026-01-01"\n[env.sandbox]\nname = "p09-multi-web-sandbox"\n`,
      'utf8',
    )
    execSync(
      'git add -A && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m add-secondary-worker',
      { cwd: appDir, stdio: 'ignore' },
    )

    const binDir = makeTempDir('aisaas-p09-')
    const primaryCountFile = join(binDir, 'primary-count.txt')
    const secondaryCountFile = join(binDir, 'secondary-count.txt')
    const secModeFile = join(binDir, 'sec-mode.txt')
    const msgFile = join(binDir, 'primary-msg.txt')
    const harness = await startShipMockServer('p09-multi-app')

    const wranglerBin = join(binDir, 'wrangler-multi.sh')
    writeFileSync(
      wranglerBin,
      `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "deploy" ] && [ "\${2:-}" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi

IS_SECONDARY=0
PREV=""
MSG=""
for ARG in "$@"; do
  if [ "$PREV" = "--config" ] && [[ "$ARG" == *wrangler.web.toml* ]]; then
    IS_SECONDARY=1
  fi
  if [ "$PREV" = "--message" ]; then
    MSG="$ARG"
  fi
  PREV="$ARG"
done

SEC_MODE="fail_hard"
if [ -f "${secModeFile}" ]; then SEC_MODE="$(cat "${secModeFile}")"; fi

if [ "\${1:-}" = "deployments" ] && [ "\${2:-}" = "list" ]; then
  if [ "$IS_SECONDARY" = "1" ]; then
    echo '[]'
    exit 0
  fi
  SAVED_MSG=""
  if [ -f "${msgFile}" ]; then SAVED_MSG="$(cat "${msgFile}")"; fi
  if [ -n "$SAVED_MSG" ]; then
    printf '[{"id":"dep-p1","created_on":"2026-12-26T10:00:00.000Z","annotations":{"workers/message":"%s"},"versions":[{"version_id":"aaaa1111-aaaa-bbbb-cccc-1234567890ef","percentage":100}]}]\\n' "$SAVED_MSG"
  else
    echo '[]'
  fi
  exit 0
fi

if [ "\${1:-}" = "deploy" ]; then
  if [ "$IS_SECONDARY" = "1" ]; then
    CNT=0
    if [ -f "${secondaryCountFile}" ]; then CNT="$(cat "${secondaryCountFile}")"; fi
    echo "$((CNT + 1))" > "${secondaryCountFile}"
    if [ "$SEC_MODE" = "fail_transient" ]; then
      echo "✘ [ERROR] Error: socket hang up on secondary worker" >&2
      exit 1
    fi
    echo "✘ [ERROR] Invalid configuration on secondary worker" >&2
    exit 1
  else
    if [ -n "$MSG" ]; then printf '%s' "$MSG" > "${msgFile}"; fi
    CNT=0
    if [ -f "${primaryCountFile}" ]; then CNT="$(cat "${primaryCountFile}")"; fi
    echo "$((CNT + 1))" > "${primaryCountFile}"
    echo "Uploaded p09-multi-app-sandbox (0.20 sec)"
    echo "  ${harness.origin}"
    echo "Current Version ID: aaaa1111-aaaa-bbbb-cccc-1234567890ef"
    exit 0
  fi
fi
exit 0
`,
      { mode: 0o755 },
    )

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = wranglerBin

      const shipArgs = [
        'project',
        'deploy',
        'ship',
        '--project',
        'p09-multi-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--all-workers',
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        'tok-p09',
        '--allow-insecure-http',
        '--json',
      ]

      // Case A: non-transient secondary failure -> MUST block as partial (not not_applied), list succeeded/failed workers, and retry MUST NOT re-submit primary!
      writeFileSync(secModeFile, 'fail_hard', 'utf8')
      const r1 = await runCli(shipArgs)
      expect(r1.exitCode).not.toBe(EXIT_CODES.OK)
      const env1 = JSON.parse(r1.stdout)
      expect(env1.ok).toBe(false)
      expect(env1.data.shipped).toBe(false)
      expect(env1.data.operation.push_state).not.toBe('not_applied')
      expect(['partial', 'unknown']).toContain(env1.data.operation.push_state)
      expect(env1.error.reason).toContain('wrangler.web.toml')
      expect(readCount(primaryCountFile)).toBe(1)

      // Retrying ship MUST NOT re-submit primary worker
      const r2 = await runCli(shipArgs)
      expect(r2.exitCode).not.toBe(EXIT_CODES.OK)
      expect(JSON.parse(r2.stdout).data.shipped).toBe(false)
      expect(readCount(primaryCountFile)).toBe(1)

      // Case B: transient secondary failure -> primary read-back alone MUST NOT mark shipped=true!
      rmSync(join(appDir, '.aisaas', 'state', 'ship', 'sandbox.json'), { force: true })
      writeFileSync(secModeFile, 'fail_transient', 'utf8')
      const r3 = await runCli(shipArgs)
      expect(r3.exitCode).not.toBe(EXIT_CODES.OK)
      const env3 = JSON.parse(r3.stdout)
      expect(env3.ok).toBe(false)
      expect(env3.data.shipped).toBe(false)
      expect(['partial', 'unknown']).toContain(env3.data.operation.push_state)
      expect(readCount(primaryCountFile)).toBe(2)

      // Retrying after transient partial MUST NOT re-submit primary
      const r4 = await runCli(shipArgs)
      expect(r4.exitCode).not.toBe(EXIT_CODES.OK)
      expect(JSON.parse(r4.stdout).data.shipped).toBe(false)
      expect(readCount(primaryCountFile)).toBe(2)

      // Case C: crash mid-submit (state='submitting') -> read-back finds primary deployed & secondary missing -> MUST NOT mark shipped=true or re-submit primary!
      const statePathP09 = join(appDir, '.aisaas', 'state', 'ship', 'sandbox.json')
      const crashedState = JSON.parse(readFileSync(statePathP09, 'utf8'))
      crashedState.status = 'in_progress'
      crashedState.push.state = 'submitting'
      crashedState.push.workers = undefined
      crashedState.push.primary_deployed = undefined
      writeFileSync(statePathP09, JSON.stringify(crashedState, null, 2), 'utf8')
      const r5 = await runCli(shipArgs)
      expect(r5.exitCode).not.toBe(EXIT_CODES.OK)
      const env5 = JSON.parse(r5.stdout)
      expect(env5.data.shipped).toBe(false)
      expect(env5.data.operation.push_state).toBe('partial')
      expect(readCount(primaryCountFile)).toBe(2)
    } finally {
      harness.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 25_000)

  it('P0-10: corrupt schema_version=1 ship state files safely block with SHIP_STATE_UNREADABLE + remote_applied=null (never TypeError or blind match)', async () => {
    const appDir = await createInitializedGitApp('p10-corrupt-app')
    const binDir = makeTempDir('aisaas-p10-')
    const modeFile = join(binDir, 'mode.txt')
    const uploadCountFile = join(binDir, 'uploads.txt')
    const messageFile = join(binDir, 'message.txt')
    const readBackCountFile = join(binDir, 'readback.txt')
    const harness = await startShipMockServer('p10-corrupt-app')
    const wranglerBin = createShipWranglerMock({
      binDir,
      origin: harness.origin,
      modeFile,
      uploadCountFile,
      messageFile,
      readBackCountFile,
    })

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = wranglerBin

      const stateDir = join(appDir, '.aisaas', 'state', 'ship')
      const statePath = join(stateDir, 'sandbox.json')
      mkdirSync(stateDir, { recursive: true })

      const validBase = {
        schema_version: 1,
        operation_id: 'ship-sandbox-aabbccddeeff',
        status: 'in_progress',
        attempt: 1,
        env: 'sandbox',
        input: {
          project_id: 'p10-corrupt-app',
          env: 'sandbox',
          commit_sha: '0000000',
          clean_head: true,
          graph_digest: null,
          local_inputs_digest: 'abc',
          config: null,
          all_workers: false,
        },
        input_digest: 'def',
        plan_id: null,
        plan_build_proof_digest: null,
        provider_message: 'aisaas-ship:ship-sandbox-aabbccddeeff',
        last_failed_step: null,
        steps: {},
        push: {
          state: 'unknown',
          release: null,
          deployed_url: null,
          verified: false,
          retried_without_api_token: false,
          error_code: null,
          read_back: null,
          verification: null,
        },
        created_at: '2026-12-26T00:00:00.000Z',
        updated_at: '2026-12-26T00:00:00.000Z',
      }

      const corruptVariants: Array<{ name: string; payload: unknown }> = [
        { name: 'steps is null', payload: { ...validBase, steps: null } },
        { name: 'steps is array', payload: { ...validBase, steps: [] } },
        { name: 'push is array', payload: { ...validBase, push: [] } },
        { name: 'input is array', payload: { ...validBase, input: [] } },
        { name: 'invalid status enum', payload: { ...validBase, status: 'bogus_status' } },
        { name: 'invalid push.state enum', payload: { ...validBase, push: { ...validBase.push, state: 'bogus_push' } } },
        { name: 'operation_id env mismatch', payload: { ...validBase, operation_id: 'ship-production-aabbccddeeff', provider_message: 'aisaas-ship:ship-production-aabbccddeeff' } },
        { name: 'empty provider_message', payload: { ...validBase, provider_message: '' } },
        { name: 'mismatched provider_message', payload: { ...validBase, provider_message: 'aisaas-ship:other' } },
      ]

      const shipArgs = [
        'project',
        'deploy',
        'ship',
        '--project',
        'p10-corrupt-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        'tok-p10',
        '--allow-insecure-http',
        '--json',
      ]

      for (const variant of corruptVariants) {
        writeFileSync(statePath, JSON.stringify(variant.payload, null, 2), 'utf8')
        const res = await runCli(shipArgs)
        expect(res.exitCode, variant.name).toBe(EXIT_CODES.GATE_FAILED)
        const env = JSON.parse(res.stdout)
        expect(env.error.code, variant.name).toBe('SHIP_STATE_UNREADABLE')
        expect(env.data.remote_applied, variant.name).toBeNull()
      }
      expect(readCount(uploadCountFile)).toBe(0)
    } finally {
      harness.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 25_000)

  it('P0-11: sanitizes --site-url credentials/query secrets from state, releases & output, and redacts deploy & step error tails', async () => {
    const appDir = await createInitializedGitApp('p11-redact-app')
    const binDir = makeTempDir('aisaas-p11-')
    const modeFile = join(binDir, 'mode.txt')
    const uploadCountFile = join(binDir, 'uploads.txt')
    const messageFile = join(binDir, 'message.txt')
    const readBackCountFile = join(binDir, 'readback.txt')
    const harness = await startShipMockServer('p11-redact-app')
    const wranglerBin = createShipWranglerMock({
      binDir,
      origin: harness.origin,
      modeFile,
      uploadCountFile,
      messageFile,
      readBackCountFile,
    })

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevConsoleTok = process.env.AISAAS_CONSOLE_TOKEN
    const prevControlTok = process.env.AISAAS_CONTROL_TOKEN
    const prevDashTok = process.env.DASHBOARD_API_TOKEN
    try {
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = wranglerBin
      process.env.AISAAS_CONSOLE_TOKEN = 'env_console_secret_abc123'
      process.env.AISAAS_CONTROL_TOKEN = 'env_control_secret_def456'
      process.env.DASHBOARD_API_TOKEN = 'env_dash_secret_ghi789'

      const originUrl = new URL(harness.origin)
      const dirtySiteUrl = `${originUrl.protocol}//siteuser:sitepass_secret_777@${originUrl.host}/?token=q_tok_111&api_key=q_key_222&access_token=q_acc_333&secret=q_sec_444&auth=q_auth_555&password=q_pwd_666&sig=q_sig_777&safe_param=keepme`

      const shipRes = await runCli([
        'project', 'deploy',
        'ship',
        '--project',
        'p11-redact-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        dirtySiteUrl,
        '--url',
        harness.origin,
        '--token',
        'tok-p11',
        '--allow-insecure-http',
        '--json',
      ])
      expect(shipRes.exitCode).toBe(EXIT_CODES.OK)

      const stateRaw = readFileSync(join(appDir, '.aisaas', 'state', 'ship', 'sandbox.json'), 'utf8')
      const releasesRaw = readFileSync(join(appDir, '.aisaas', 'state', 'releases.json'), 'utf8')
      const combinedOutputs = [shipRes.stdout, stateRaw, releasesRaw].join('\n')

      for (const secret of [
        'siteuser',
        'sitepass_secret_777',
        'q_tok_111',
        'q_key_222',
        'q_acc_333',
        'q_sec_444',
        'q_auth_555',
        'q_pwd_666',
        'q_sig_777',
      ]) {
        expect(combinedOutputs).not.toContain(secret)
      }
      expect(JSON.parse(shipRes.stdout).data.deployed_url).toContain('safe_param=keepme')

      // Part 2: Wrangler deploy error output with sensitive fields & env tokens MUST be redacted in both push and ship
      const leakyWrangler = join(binDir, 'wrangler-leaky-err.sh')
      writeFileSync(
        leakyWrangler,
        `#!/usr/bin/env bash
if [ "\${1:-}" = "deploy" ] && [ "\${2:-}" = "--dry-run" ]; then
  cp server/index.ts "$4/index.js"
  exit 0
fi
echo "Failed hitting https://bob:bobpass_secret@api.example.com/v1 access_token=at_leak_1 refresh_token=rt_leak_2 secret=sec_leak_3 password=pwd_leak_4 x-api-key: xak_leak_5 env_console_secret_abc123 env_control_secret_def456 env_dash_secret_ghi789" >&2
exit 1
`,
        { mode: 0o755 },
      )
      process.env.AISAAS_WRANGLER_BIN = leakyWrangler
      rmSync(join(appDir, '.aisaas', 'state', 'ship', 'sandbox.json'), { force: true })

      const errShip = await runCli([
        'project', 'deploy',
        'ship',
        '--project',
        'p11-redact-app',
        '--env',
        'sandbox',
        '--dir',
        appDir,
        '--site-url',
        harness.origin,
        '--url',
        harness.origin,
        '--token',
        'tok-p11',
        '--allow-insecure-http',
        '--json',
      ])
      expect(errShip.exitCode).not.toBe(EXIT_CODES.OK)
      for (const leaked of [
        'bobpass_secret',
        'at_leak_1',
        'rt_leak_2',
        'sec_leak_3',
        'pwd_leak_4',
        'xak_leak_5',
        'env_console_secret_abc123',
        'env_control_secret_def456',
        'env_dash_secret_ghi789',
      ]) {
        expect(errShip.stdout).not.toContain(leaked)
      }

      // Direct unit checks for sanitizeUrlForState & redactShipText
      expect(
        sanitizeUrlForState(
          'https://u:p@app.example.com/path?token=a&key=b&secret=c&auth=d&password=e&api_key=f&access_token=g&sig=h&ok=1',
        ),
      ).toBe('https://app.example.com/path?ok=1')
      expect(sanitizeUrlForState('https://app.example.com')).toBe('https://app.example.com')
      const redacted = redactShipText(
        'https://u:pw@host.io access_token=t1 refresh_token=t2 secret=s1 password=p1 x-api-key: k1',
        ['custom_secret_val'],
      )
      expect(redacted).not.toContain('pw@')
      expect(redacted).not.toContain('t1')
      expect(redacted).not.toContain('t2')
      expect(redacted).not.toContain('s1')
      expect(redacted).not.toContain('p1')
      expect(redacted).not.toContain('k1')
    } finally {
      harness.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevConsoleTok === undefined) delete process.env.AISAAS_CONSOLE_TOKEN
      else process.env.AISAAS_CONSOLE_TOKEN = prevConsoleTok
      if (prevControlTok === undefined) delete process.env.AISAAS_CONTROL_TOKEN
      else process.env.AISAAS_CONTROL_TOKEN = prevControlTok
      if (prevDashTok === undefined) delete process.env.DASHBOARD_API_TOKEN
      else process.env.DASHBOARD_API_TOKEN = prevDashTok
    }
  }, 25_000)
})
