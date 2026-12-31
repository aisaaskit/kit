import { execSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  hasWranglerOAuthConfig,
  isCloudflareAuthFailure,
  resolveWranglerBin,
  runWranglerWithAuthFallback,
} from '../core/wrangler.js'
import { runCli } from '../index.js'
import { parseWranglerDeployOutput } from '../services/project/deploy/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

async function initSampleApp(): Promise<string> {
  const root = makeTempDir('aisaas-env-deploy-')
  const appDir = join(root, 'sample-app')
  const res = await runCli(['project', 'init', 'Sample App', '--template', 'tool-first', '--dir', appDir, '--json'])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

describe('env isolation, deploy push authorization, and db destructive migration guards', () => {
  it('blocks cross-environment D1 resource mixing and client secret leaks in env check', async () => {
    const appDir = await initSampleApp()

    // Clean template passes env check
    const okCheck = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(okCheck.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(okCheck.stdout).data.preview_only).toBe(true)

    // Inject cross-environment D1 database_id collision between sandbox and production
    const wranglerPath = join(appDir, 'wrangler.jsonc')
    const origWrangler = readFileSync(wranglerPath, 'utf8')
    const mixedWrangler = origWrangler.replace('sandbox-sample-app-d1', 'prod-sample-app-d1')
    writeFileSync(wranglerPath, mixedWrangler, 'utf8')

    const mixedRes = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(mixedRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const mixedData = JSON.parse(mixedRes.stdout).data as {
      findings: Array<{ code: string }>
    }
    expect(mixedData.findings.some((f) => f.code === 'CROSS_ENV_D1_MIXING')).toBe(true)

    // Restore wrangler and inject a leaked secret into client directory
    writeFileSync(wranglerPath, origWrangler, 'utf8')
    const fakeSecret = ['sk', 'live', '0123456789abcdefghij'].join('_')
    writeFileSync(
      join(appDir, 'web', 'src', 'leaked.ts'),
      `export const oops = '${fakeSecret}'\n`,
      'utf8',
    )

    const leakRes = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(leakRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(leakRes.stdout).not.toContain(fakeSecret)
    const leakData = JSON.parse(leakRes.stdout).data as {
      findings: Array<{ code: string }>
    }
    expect(leakData.findings.some((f) => f.code === 'CLIENT_SECRET_LEAK')).toBe(true)
  })

  it('rejects deploy push --yes without a valid plan or production approval, and prevents preview-only plans from generating release records', async () => {
    const appDir = await initSampleApp()

    // 1. Missing --plan even with --yes -> INVALID_ARGS (2)
    const noPlanRes = await runCli([
      'project', 'deploy',
      'push',
      '--env',
      'production',
      '--yes',
      '--dir',
      appDir,
      '--json',
    ])
    expect(noPlanRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

    // 2. Bogus --plan even with --yes -> FORBIDDEN (6)
    const badPlanRes = await runCli([
      'project', 'deploy',
      'push',
      '--env',
      'production',
      '--plan',
      'plan-fake-123',
      '--yes',
      '--dir',
      appDir,
      '--json',
    ])
    expect(badPlanRes.exitCode).toBe(EXIT_CODES.FORBIDDEN)

    // 3. Valid production plan, but --yes without approval token -> AWAITING_AUTH (4)
    const prodPlanRes = await runCli(['project', 'deploy', 'plan', '--env', 'production', '--dir', appDir, '--json'])
    expect(prodPlanRes.exitCode).toBe(EXIT_CODES.OK)
    const prodPlanId = (JSON.parse(prodPlanRes.stdout).data as { plan_id: string }).plan_id
    expect(existsSync(join(appDir, '.aisaas', 'state', 'build-proof.json'))).toBe(true)

    const unauthProdPush = await runCli([
      'project', 'deploy',
      'push',
      '--env',
      'production',
      '--plan',
      prodPlanId,
      '--yes',
      '--dir',
      appDir,
      '--json',
    ])
    expect(unauthProdPush.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)

    // 4. Sandbox plan + push --dry-run + real push + verify
    const sbPlanRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(sbPlanRes.exitCode).toBe(EXIT_CODES.OK)
    const sbPlanId = (JSON.parse(sbPlanRes.stdout).data as { plan_id: string }).plan_id

    const dryPush = await runCli([
      'project', 'deploy',
      'push',
      '--env',
      'sandbox',
      '--plan',
      sbPlanId,
      '--dry-run',
      '--dir',
      appDir,
      '--json',
    ])
    expect(dryPush.exitCode).toBe(EXIT_CODES.OK)

    const realPush = await runCli([
      'project', 'deploy',
      'push',
      '--env',
      'sandbox',
      '--plan',
      sbPlanId,
      '--dir',
      appDir,
      '--json',
    ])
    expect(realPush.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(realPush.stdout).error.code).toBe('PLAN_PREVIEW_ONLY')
    expect(JSON.parse(dryPush.stdout).data.deployed).toBe(false)
    expect(existsSync(join(appDir, '.aisaas/state/releases.json'))).toBe(false)

    const verifyRes = await runCli(['project', 'deploy', 'verify', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
  })

  it('invalidates a plan after backend, migration or binding drift, including without Git or installed dependencies', async () => {
    const dir = await initSampleApp()
    const flags = ['--env', 'sandbox', '--dir', dir, '--json']
    const plan = async () => JSON.parse((await runCli(['project', 'deploy', 'plan', ...flags])).stdout).data
    const initial = await plan()
    expect(initial).toMatchObject({ preview_only: true, clean_head: false, worker_bundled: false })
    let previous = initial.build_proof_digest
    for (const file of ['server/index.ts', 'database/migrations/0001_init.sql', 'wrangler.jsonc']) {
      const path = join(dir, file)
      writeFileSync(path, readFileSync(path, 'utf8') + '\n')
      const current = (await plan()).build_proof_digest
      expect(current).not.toBe(previous)
      previous = current
    }
    const stale = await runCli(['project', 'deploy', 'push', '--plan', initial.plan_id, '--dry-run', ...flags])
    expect(JSON.parse(stale.stdout).error.code).toBe('BUILD_PROOF_CHANGED')
  })

  it('blocks destructive SQL migrations without explicit approval', async () => {
    const appDir = await initSampleApp()
    writeFileSync(
      join(appDir, 'database', 'migrations', '0002_drop_legacy.sql'),
      'DROP TABLE analyses;\n',
      'utf8',
    )

    const migRes = await runCli(['project', 'db', 'migrate',
      '--env',
      'sandbox',
      '--yes',
      '--dir',
      appDir,
      '--json',
    ])
    expect(migRes.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(migRes.stdout).error.code).toBe('DESTRUCTIVE_MIGRATION_BLOCKED')
  })
  it('reports clean_head=false on an empty git repository without commits', async () => {
    const appDir = await initSampleApp()
    execSync('git init -b main', { cwd: appDir, stdio: 'ignore' })

    const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(planRes.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(planRes.stdout).data as { clean_head: boolean; commit_sha: string }
    expect(data.clean_head).toBe(false)
    expect(data.commit_sha).toBe('0000000')
  })

  it('prefers custom domain routes and configured production domain over *.workers.dev in parseWranglerDeployOutput', () => {
    const customDomainOutput = `
Uploaded listvaro (2.10 sec)
Deployed listvaro triggers (0.41 sec)
  https://listvaro.example-account.workers.dev
  www.listvaro.com (custom domain)
  listvaro.com (custom domain)
Current Version ID: 0e7e43ce-5833-43fc-8d5f-f5a98e6b6099
`
    const prodParsed = parseWranglerDeployOutput(customDomainOutput, { env: 'production' })
    expect(prodParsed.versionId).toBe('0e7e43ce-5833-43fc-8d5f-f5a98e6b6099')
    expect(prodParsed.deployedUrl).toBe('https://listvaro.com')

    // Even without options, explicit custom domain trigger wins over *.workers.dev
    const defaultParsed = parseWranglerDeployOutput(`
Uploaded aisaas-dashboard (4.27 sec)
Deployed aisaas-dashboard triggers (1.31 sec)
  https://aisaas-dashboard.example-account.workers.dev
  console.aisaaskit.app (custom domain)
  dashboard.aisaaskit.app (custom domain)
Current Version ID: 0e988340-0baa-4df0-b56c-262965e43bc9
`)
    expect(defaultParsed.deployedUrl).toBe('https://console.aisaaskit.app')

    // When wrangler only prints *.workers.dev in production, prefer configured production domain
    const workersDevOnly = `
Uploaded listvaro (2.10 sec)
Deployed listvaro triggers (0.41 sec)
  https://listvaro.example-account.workers.dev
Current Version ID: 0e7e43ce-5833-43fc-8d5f-f5a98e6b6099
`
    const prodWithPreferred = parseWranglerDeployOutput(workersDevOnly, {
      env: 'production',
      preferredDomain: 'https://listvaro.com/',
    })
    expect(prodWithPreferred.deployedUrl).toBe('https://listvaro.com')

    // Sandbox env must keep *.workers.dev and never be overridden by a custom preferredDomain
    const sandboxParsed = parseWranglerDeployOutput(
      `
Uploaded listvaro-sandbox (2.10 sec)
Deployed listvaro-sandbox triggers (0.41 sec)
  https://listvaro-sandbox.example-account.workers.dev
Current Version ID: 0e7e43ce-5833-43fc-8d5f-f5a98e6b6099
`,
      { env: 'sandbox', preferredDomain: 'https://listvaro.com' },
    )
    expect(sandboxParsed.deployedUrl).toBe('https://listvaro-sandbox.example-account.workers.dev')
  })

  it('executes real wrangler deploy, parses Version ID & URL, refuses fake ledger on failure, and auto-probes /api/health in deploy verify', async () => {
    const parsed = parseWranglerDeployOutput(`
Uploaded stmtproof-sandbox (2.10 sec)
Deployed stmtproof-sandbox triggers (0.41 sec)
  https://stmtproof-sandbox.example-account.workers.dev
Current Version ID: 0e7e43ce-5833-43fc-8d5f-f5a98e6b6099
`)
    expect(parsed.versionId).toBe('0e7e43ce-5833-43fc-8d5f-f5a98e6b6099')
    expect(parsed.deployedUrl).toBe('https://stmtproof-sandbox.example-account.workers.dev')

    let healthStatus = 200
    let seenQaHeader: string | undefined
    const server = createServer((req, res) => {
      if (req.url === '/api/health') {
        seenQaHeader = String(req.headers['x-aisaas-qa'] ?? '')
        res.statusCode = healthStatus
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: healthStatus === 200 }))
        return
      }
      res.statusCode = 404
      res.end('Not Found')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const mockBaseUrl = `http://127.0.0.1:${addr.port}`

    const appDir = await initSampleApp()
    mkdirSync(join(appDir,'dist'),{recursive:true})
    writeFileSync(join(appDir,'dist/index.html'), '<h1>Fixture</h1>')
    writeFileSync(join(appDir,'.gitignore'), '.aisaas/state/\ndist/\n')
    const cfg = join(appDir,'wrangler.jsonc')
    writeFileSync(cfg,readFileSync(cfg,'utf8').replace('sandbox-sample-app-d1','12345678-aaaa-bbbb-cccc-1234567890ab'))
    execSync('git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m fixture', {cwd:appDir,stdio:'ignore'})
    const mockDry = 'if [ "$2" = "--dry-run" ]; then cp server/index.ts "$4/index.js"; exit 0; fi'
    const binDir = makeTempDir('aisaas-mock-wrangler-')
    const okBin = join(binDir, 'wrangler-ok.sh')
    const failBin = join(binDir, 'wrangler-fail.sh')

    writeFileSync(
      okBin,
      `#!/usr/bin/env bash
${mockDry}
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "CLOUDFLARE_API_TOKEN was not unset!" >&2
  exit 2
fi
echo "Uploaded sample-app-sandbox (1.00 sec)"
echo "Deployed sample-app-sandbox triggers (0.20 sec)"
echo "  ${mockBaseUrl.replace('http://', 'https://')}"
echo "Current Version ID: 12345678-aaaa-bbbb-cccc-1234567890ab"
`,
      'utf8',
    )
    chmodSync(okBin, 0o755)

    writeFileSync(
      failBin,
      `#!/usr/bin/env bash
${mockDry}
echo "Simulated Cloudflare auth failure" >&2
exit 1
`,
      'utf8',
    )
    chmodSync(failBin, 0o755)

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevCf = process.env.CLOUDFLARE_API_TOKEN
    try {
      process.env.AISAAS_WRANGLER_BIN = okBin
      const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(planRes.exitCode).toBe(EXIT_CODES.OK)
      const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id

      // 1. Failing wrangler deploy must return EXECUTION_FAILED and NOT write releases.json
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'
      process.env.AISAAS_WRANGLER_BIN = failBin
      const failPush = await runCli(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', planId, '--dir', appDir, '--json'])
      expect(failPush.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      expect(JSON.parse(failPush.stdout).error.code).toBe('WRANGLER_DEPLOY_FAILED')
      expect(existsSync(join(appDir, '.aisaas', 'state', 'releases.json'))).toBe(false)

      // A successful process without a provider receipt cannot establish deployment.
      const missingBin = join(binDir, 'no-receipt.sh')
      writeFileSync(missingBin, `#!/usr/bin/env bash
${mockDry}
exit 0
`, { mode: 0o755 })
      process.env.AISAAS_WRANGLER_BIN = missingBin
      const missing = await runCli(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', planId, '--dir', appDir, '--json'])
      expect(JSON.parse(missing.stdout).error.code).toBe('WRANGLER_RECEIPT_MISSING')
      expect(existsSync(join(appDir, '.aisaas', 'state', 'releases.json'))).toBe(false)

      // A changed generated Worker (e.g. transitive dependency) must block even a dry run.
      writeFileSync(missingBin, '#!/usr/bin/env bash\necho changed > "$4/index.js"\n')
      const drift = await runCli(['project', 'deploy','push','--env','sandbox','--plan',planId,'--dir',appDir,'--dry-run','--json'])
      expect(JSON.parse(drift.stdout).error.code).toBe('BUILD_PROOF_CHANGED')

      // 2. Successful wrangler deploy strips CLOUDFLARE_API_TOKEN and writes real Version ID + deployed_url
      process.env.CLOUDFLARE_API_TOKEN = 'should-be-stripped-by-cli'
      process.env.AISAAS_WRANGLER_BIN = okBin
      const okPush = await runCli(['project', 'deploy', 'push', '--env', 'sandbox', '--plan', planId, '--dir', appDir, '--json'])
      expect(okPush.exitCode).toBe(EXIT_CODES.OK)
      const pushData = JSON.parse(okPush.stdout).data as {
        simulated: boolean
        release: { provider_version_id: string; deployed_url: string }
      }
      expect(pushData.simulated).toBe(false)
      expect(pushData.release.provider_version_id).toBe('12345678-aaaa-bbbb-cccc-1234567890ab')
      expect(pushData.release.deployed_url).toBe(mockBaseUrl.replace('http://', 'https://'))

      // Point stored deployed_url to http mock server for auto-probe without --url
      const relFile = join(appDir, '.aisaas', 'state', 'releases.json')
      const rels = JSON.parse(readFileSync(relFile, 'utf8')) as Array<{ deployed_url?: string }>
      rels[0].deployed_url = mockBaseUrl
      writeFileSync(relFile, JSON.stringify(rels, null, 2), 'utf8')

      // 3. deploy verify without --url auto-probes /api/health with X-AISaaS-QA: 1
      const verifyOk = await runCli(['project', 'deploy', 'verify', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(verifyOk.exitCode).toBe(EXIT_CODES.OK)
      const verifyOkData = JSON.parse(verifyOk.stdout).data as {
        verified: boolean
        health_check: { ok: boolean; status: number; url: string }
      }
      expect(verifyOkData.verified).toBe(true)
      expect(verifyOkData.health_check.ok).toBe(true)
      expect(verifyOkData.health_check.status).toBe(200)
      expect(seenQaHeader).toBe('1')

      // 4. Unhealthy /api/health (503) fails deploy verify
      healthStatus = 503
      const verifyFail = await runCli(['project', 'deploy', 'verify', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(verifyFail.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const verifyFailData = JSON.parse(verifyFail.stdout).data as {
        verified: boolean
        health_check: { ok: boolean; status: number }
      }
      expect(verifyFailData.verified).toBe(false)
      expect(verifyFailData.health_check.ok).toBe(false)
      expect(verifyFailData.health_check.status).toBe(503)
    } finally {
      server.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevCf === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevCf
    }
  }, 15_000)

  it('deploy verify passes gracefully with local_release_record=false after direct wrangler deploy when live /api/health returns 200, checks remote Dashboard releases, and still fails exit 7 on unhealthy health or release mismatch', async () => {
    let healthStatus = 200
    let remoteReleases: Array<Record<string, unknown>> = []
    const server = createServer((req, res) => {
      if (req.url === '/api/health') {
        res.statusCode = healthStatus
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: healthStatus === 200 }))
        return
      }
      if (req.url?.includes('/releases')) {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ releases: remoteReleases }))
        return
      }
      res.statusCode = 404
      res.end('Not Found')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const mockBaseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const appDir = await initSampleApp()
      // Generate build-proof.json without running deploy push (simulating direct `wrangler deploy`)
      const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(planRes.exitCode).toBe(EXIT_CODES.OK)
      const planData = JSON.parse(planRes.stdout).data as { build_proof_digest: string; project_id: string }
      expect(existsSync(join(appDir, '.aisaas', 'state', 'releases.json'))).toBe(false)

      // 1a. Without --allow-untracked-release, no local/remote release record fails closed (NO_RELEASE_RECORD)
      const strictVerify = await runCli([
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
      expect(strictVerify.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const strictJson = JSON.parse(strictVerify.stdout) as {
        error: { code: string }
        data: { verified: boolean; failure_code: string }
      }
      expect(strictJson.error.code).toBe('NO_RELEASE_RECORD')
      expect(strictJson.data.verified).toBe(false)

      // 1b. With explicit --allow-untracked-release -> passes exit 0 with advisory notice
      const directVerify = await runCli([
        'project', 'deploy',
        'verify',
        '--env',
        'sandbox',
        '--site-url',
        mockBaseUrl,
        '--allow-untracked-release',
        '--dir',
        appDir,
        '--json',
      ])
      expect(directVerify.exitCode).toBe(EXIT_CODES.OK)
      const directJson = JSON.parse(directVerify.stdout) as {
        verdict: string
        notices: string[]
        data: {
          verified: boolean
          latest_release: unknown
          local_release_record: boolean
          build_proof_present: boolean
          health_check: { ok: boolean; status: number }
        }
      }
      expect(directJson.verdict).toBe('passed')
      expect(directJson.data.verified).toBe(true)
      expect(directJson.data.latest_release).toBeNull()
      expect(directJson.data.local_release_record).toBe(false)
      expect(directJson.data.build_proof_present).toBe(true)
      expect(directJson.data.health_check.ok).toBe(true)
      expect(directJson.notices.some((n) => n.includes('aisaaskit project deploy push'))).toBe(true)

      // 2. Remote Dashboard release matches local build_proof_digest -> passes exit 0 with latest_release populated
      remoteReleases = [
        {
          release_id: 'rel-sandbox-abcd1234',
          project_id: planData.project_id,
          env: 'sandbox',
          commit_sha: '1234567',
          artifact_digest: planData.build_proof_digest,
          provider_version_id: '12345678-aaaa-bbbb-cccc-1234567890ab',
          deployed_url: mockBaseUrl,
          build_proof_digest: planData.build_proof_digest,
          deployed_at: new Date().toISOString(),
        },
      ]
      const remoteOk = await runCli([
        'project', 'deploy',
        'verify',
        '--env',
        'sandbox',
        '--url',
        mockBaseUrl,
        '--token',
        'test-tok',
        '--dir',
        appDir,
        '--json',
      ])
      expect(remoteOk.exitCode).toBe(EXIT_CODES.OK)
      const remoteOkJson = JSON.parse(remoteOk.stdout) as {
        verdict: string
        data: { verified: boolean; local_release_record: boolean; latest_release: { release_id: string } }
      }
      expect(remoteOkJson.verdict).toBe('passed')
      expect(remoteOkJson.data.verified).toBe(true)
      expect(remoteOkJson.data.local_release_record).toBe(false)
      expect(remoteOkJson.data.latest_release.release_id).toBe('rel-sandbox-abcd1234')

      // 3. Remote Dashboard release digest mismatch -> fails exit 7
      remoteReleases[0].build_proof_digest = 'deadbeef'.repeat(8)
      const remoteMismatch = await runCli([
        'project', 'deploy',
        'verify',
        '--env',
        'sandbox',
        '--url',
        mockBaseUrl,
        '--token',
        'test-tok',
        '--dir',
        appDir,
        '--json',
      ])
      expect(remoteMismatch.exitCode).toBe(EXIT_CODES.GATE_FAILED)

      // 4. Unhealthy /api/health (503) with no local release -> fails exit 7
      remoteReleases = []
      healthStatus = 503
      const unhealthy = await runCli([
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
      expect(unhealthy.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    } finally {
      server.close()
    }
  })

  it('v0.2.5: isCloudflareAuthFailure and runWranglerWithAuthFallback auto-retry without CLOUDFLARE_API_TOKEN when OAuth config exists', () => {
    expect(isCloudflareAuthFailure('Authentication error [code: 10000]')).toBe(true)
    expect(isCloudflareAuthFailure('Error: code: 10000')).toBe(true)
    expect(isCloudflareAuthFailure('Invalid access token')).toBe(true)
    expect(isCloudflareAuthFailure('Unable to authenticate request')).toBe(true)
    expect(isCloudflareAuthFailure('CLOUDFLARE_API_TOKEN lacks D1 permissions')).toBe(true)
    expect(isCloudflareAuthFailure('SQL syntax error near SELECT')).toBe(false)

    // resolveWranglerBin prefers local node_modules/.bin/wrangler
    const fakeProj = makeTempDir('aisaas-wrangler-resolve-')
    const localBinDir = join(fakeProj, 'node_modules', '.bin')
    mkdirSync(localBinDir, { recursive: true })
    const localWrangler = join(localBinDir, 'wrangler')
    writeFileSync(localWrangler, '#!/usr/bin/env bash\necho ok\n', { mode: 0o755 })

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    delete process.env.AISAAS_WRANGLER_BIN
    try {
      expect(resolveWranglerBin(fakeProj)).toEqual({ cmd: localWrangler, prefixArgs: [] })
    } finally {
      if (prevBin !== undefined) process.env.AISAAS_WRANGLER_BIN = prevBin
    }

    // Mock wrangler script that fails with code 10000 when CLOUDFLARE_API_TOKEN is set and succeeds when unset
    const binDir = makeTempDir('aisaas-wrangler-fallback-')
    const mockWrangler = join(binDir, 'wrangler-auth-fallback.sh')
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "Authentication error [code: 10000]: Unable to authenticate request" >&2
  exit 1
fi
echo "oauth-ok:$*"
exit 0
`,
      { mode: 0o755 },
    )

    const homeWithOAuth = makeTempDir('aisaas-oauth-home-')
    mkdirSync(join(homeWithOAuth, '.wrangler', 'config'), { recursive: true })
    writeFileSync(join(homeWithOAuth, '.wrangler', 'config', 'default.toml'), 'oauth_token = "ok"\n', 'utf8')
    const homeWithoutOAuth = makeTempDir('aisaas-no-oauth-home-')

    expect(hasWranglerOAuthConfig(homeWithOAuth)).toBe(true)
    expect(hasWranglerOAuthConfig(homeWithoutOAuth)).toBe(false)

    process.env.AISAAS_WRANGLER_BIN = mockWrangler
    try {
      // 1. With OAuth config present -> auto-retries without CLOUDFLARE_API_TOKEN
      const retried = runWranglerWithAuthFallback(['whoami'], {
        cwd: fakeProj,
        env: { ...process.env, CLOUDFLARE_API_TOKEN: 'bad-scoped-token' },
        homeDir: homeWithOAuth,
      })
      expect(retried.status).toBe(0)
      expect(retried.retriedWithoutApiToken).toBe(true)
      expect(retried.stdout.trim()).toBe('oauth-ok:whoami')

      // 2. Without OAuth config -> does NOT retry
      const noRetry = runWranglerWithAuthFallback(['whoami'], {
        cwd: fakeProj,
        env: { ...process.env, CLOUDFLARE_API_TOKEN: 'bad-scoped-token' },
        homeDir: homeWithoutOAuth,
      })
      expect(noRetry.status).toBe(1)
      expect(noRetry.retriedWithoutApiToken).toBe(false)

      // 3. With forceUnsetApiToken -> strips token on first call without retry
      const forced = runWranglerWithAuthFallback(['whoami'], {
        cwd: fakeProj,
        env: { ...process.env, CLOUDFLARE_API_TOKEN: 'bad-scoped-token' },
        homeDir: homeWithoutOAuth,
        forceUnsetApiToken: true,
      })
      expect(forced.status).toBe(0)
      expect(forced.retriedWithoutApiToken).toBe(false)
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  })

  it('v0.2.5: env provision --env sandbox --dry-run detects placeholder D1/R2 bindings and real mode creates + patches wrangler.jsonc', async () => {
    const appDir = await initSampleApp()
    const wranglerPath = join(appDir, 'wrangler.jsonc')
    const beforeContent = readFileSync(wranglerPath, 'utf8')

    // 1. Dry-run reports exact placeholder D1 + R2 bindings without mutating wrangler.jsonc
    const dryRes = await runCli(['project', 'env', 'provision', '--env', 'sandbox', '--dry-run', '--dir', appDir, '--json'])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryData = JSON.parse(dryRes.stdout).data as {
      env: string
      dry_run: boolean
      wrangler_config_path: string
      patched_config: boolean
      d1_to_create: Array<{ binding: string; database_name: string; current_database_id: string }>
      r2_to_create: Array<{ binding: string; bucket_name: string }>
    }
    expect(dryData.env).toBe('sandbox')
    expect(dryData.dry_run).toBe(true)
    expect(dryData.patched_config).toBe(false)
    expect(dryData.wrangler_config_path).toBe(wranglerPath)
    expect(dryData.d1_to_create).toEqual([
      {
        binding: 'DB',
        database_name: 'sample-app-sandbox-db',
        current_database_id: 'sandbox-sample-app-d1',
      },
    ])
    expect(dryData.r2_to_create).toEqual([
      {
        binding: 'STORAGE',
        bucket_name: 'sample-app-sandbox-r2',
      },
    ])
    expect(readFileSync(wranglerPath, 'utf8')).toBe(beforeContent)

    // 2. Real mode with mock wrangler (simulating stale CLOUDFLARE_API_TOKEN fallback) creates D1/R2 & patches only sandbox database_id
    const binDir = makeTempDir('aisaas-provision-wrangler-')
    const mockWrangler = join(binDir, 'wrangler-provision.sh')
    const createdUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "Authentication error [code: 10000]" >&2
  exit 1
fi
if [ "$1" = "d1" ] && [ "$2" = "list" ]; then
  echo '[]'
  exit 0
fi
if [ "$1" = "d1" ] && [ "$2" = "create" ]; then
  echo '{"d1_databases":[{"binding":"DB","database_name":"'"$3"'","database_id":"${createdUuid}"}]}'
  exit 0
fi
if [ "$1" = "r2" ] && [ "$2" = "bucket" ] && [ "$3" = "list" ]; then
  echo 'name: existing-other-bucket'
  exit 0
fi
if [ "$1" = "r2" ] && [ "$2" = "bucket" ] && [ "$3" = "create" ]; then
  echo "Created bucket '$4'"
  exit 0
fi
echo "Unexpected args: $*" >&2
exit 9
`,
      { mode: 0o755 },
    )

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevCf = process.env.CLOUDFLARE_API_TOKEN
    try {
      process.env.AISAAS_WRANGLER_BIN = mockWrangler
      process.env.CLOUDFLARE_API_TOKEN = 'stale-token-triggers-fallback'
      const realRes = await runCli(['project', 'env', 'provision', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(realRes.exitCode).toBe(EXIT_CODES.OK)
      const realEnv = JSON.parse(realRes.stdout) as {
        notices: string[]
        data: {
          patched_config: boolean
          retried_without_api_token: boolean
          d1_created: Array<{ binding: string; database_name: string; database_id: string }>
          r2_created: Array<{ binding: string; bucket_name: string }>
        }
      }
      expect(realEnv.data.patched_config).toBe(true)
      expect(realEnv.data.retried_without_api_token).toBe(true)
      expect(realEnv.data.d1_created).toEqual([
        { binding: 'DB', database_name: 'sample-app-sandbox-db', database_id: createdUuid },
      ])
      expect(realEnv.data.r2_created).toEqual([
        { binding: 'STORAGE', bucket_name: 'sample-app-sandbox-r2' },
      ])
      expect(realEnv.notices.some((n) => n.includes('CLOUDFLARE_API_TOKEN'))).toBe(true)

      // Verify wrangler.jsonc patched sandbox ONLY, preserved comments, and left local & production intact
      const afterContent = readFileSync(wranglerPath, 'utf8')
      expect(afterContent).toContain(`"database_id": "${createdUuid}"`)
      expect(afterContent).toContain('"database_id": "local-sample-app-d1"')
      expect(afterContent).toContain('"database_id": "prod-sample-app-d1"')
      expect(afterContent).toContain('// Local development bindings')

      // Subsequent dry-run sees zero D1 left to provision
      const dryAfter = await runCli(['project', 'env', 'provision', '--env', 'sandbox', '--dry-run', '--dir', appDir, '--json'])
      expect(dryAfter.exitCode).toBe(EXIT_CODES.OK)
      const dryAfterData = JSON.parse(dryAfter.stdout).data as {
        d1_to_create: unknown[]
        d1_already_configured: Array<{ database_id: string }>
      }
      expect(dryAfterData.d1_to_create).toEqual([])
      expect(dryAfterData.d1_already_configured).toEqual([
        { binding: 'DB', database_name: 'sample-app-sandbox-db', database_id: createdUuid },
      ])
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevCf === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevCf
    }
  })

  it('v0.2.5: db migrate --env sandbox supports --dry-run and returns wrangler_applied + auth-fallback notice on remote apply', async () => {
    const appDir = await initSampleApp()

    const dryRes = await runCli(['project', 'db', 'migrate', '--env', 'sandbox', '--dry-run', '--dir', appDir, '--json'])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryData = JSON.parse(dryRes.stdout).data as {
      env: string
      dry_run: boolean
      planned: string[]
      applied: string[]
    }
    expect(dryData.env).toBe('sandbox')
    expect(dryData.dry_run).toBe(true)
    expect(dryData.planned).toContain('0001_init.sql')
    expect(dryData.planned.length).toBeGreaterThanOrEqual(1)
    expect(dryData.applied).toEqual([])

    const binDir = makeTempDir('aisaas-db-remote-v025-')
    const mockWrangler = join(binDir, 'wrangler-d1-fallback.sh')
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "Authentication error [code: 10000]" >&2
  exit 1
fi
echo "Applied 1 migration remotely"
exit 0
`,
      { mode: 0o755 },
    )

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevCf = process.env.CLOUDFLARE_API_TOKEN
    try {
      process.env.AISAAS_WRANGLER_BIN = mockWrangler
      process.env.CLOUDFLARE_API_TOKEN = 'stale-token-for-d1'
      const remoteRes = await runCli(['project', 'db', 'migrate', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(remoteRes.exitCode).toBe(EXIT_CODES.OK)
      const remoteEnv = JSON.parse(remoteRes.stdout) as {
        notices: string[]
        data: {
          mode: string
          remote_executed: boolean
          wrangler_applied: boolean
          retried_without_api_token: boolean
        }
      }
      expect(remoteEnv.data.mode).toBe('wrangler_d1_remote')
      expect(remoteEnv.data.remote_executed).toBe(true)
      expect(remoteEnv.data.wrangler_applied).toBe(true)
      expect(remoteEnv.data.retried_without_api_token).toBe(true)
      expect(remoteEnv.notices.some((n) => n.includes('CLOUDFLARE_API_TOKEN'))).toBe(true)
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevCf === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevCf
    }
  })

  it('v0.2.5: env check reports credentials_readiness callback/webhook URLs and blocks mixed live/sandbox Paddle key prefixes without leaking secrets', async () => {
    const appDir = await initSampleApp()

    // Clean sandbox check outputs expected OAuth & Paddle webhook URLs
    const sbClean = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(sbClean.exitCode).toBe(EXIT_CODES.OK)
    const sbData = JSON.parse(sbClean.stdout).data as {
      credentials_readiness: {
        env: string
        base_url: string
        google_oauth_callback_url: string
        paddle_webhook_url: string
        paddle_key_prefix_ok: boolean | null
        paddle_key_prefix_status?: string
        issues: Array<{ key: string; detected_prefix: string }>
      }
    }
    expect(sbData.credentials_readiness.env).toBe('sandbox')
    expect(sbData.credentials_readiness.base_url).toBe('https://sandbox.sample-app.example.com')
    expect(sbData.credentials_readiness.google_oauth_callback_url).toBe(
      'https://sandbox.sample-app.example.com/api/auth/google/callback',
    )
    expect(sbData.credentials_readiness.paddle_webhook_url).toBe(
      'https://sandbox.sample-app.example.com/api/billing/webhook',
    )
    expect(sbData.credentials_readiness.paddle_key_prefix_ok).toBe(null)
    expect(sbData.credentials_readiness.paddle_key_prefix_status).toBe('not_configured')
    expect(sbData.credentials_readiness.issues).toEqual([])

    // Live Paddle key in .dev.vars while targeting sandbox -> GATE_FAILED & redacted
    const fakeLiveSecret = 'pdl_live_apikey_supersecret999999'
    writeFileSync(join(appDir, '.dev.vars'), `PADDLE_API_KEY=${fakeLiveSecret}\n`, 'utf8')
    const sbBad = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(sbBad.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(sbBad.stdout).not.toContain(fakeLiveSecret)
    const sbBadData = JSON.parse(sbBad.stdout).data as {
      findings: Array<{ code: string }>
      credentials_readiness: { paddle_key_prefix_ok: boolean; issues: Array<{ detected_prefix: string }> }
    }
    expect(sbBadData.findings.some((f) => f.code === 'PADDLE_LIVE_KEY_IN_SANDBOX')).toBe(true)
    expect(sbBadData.credentials_readiness.paddle_key_prefix_ok).toBe(false)
    expect(sbBadData.credentials_readiness.issues[0].detected_prefix).toBe('pdl_live_')
    rmSync(join(appDir, '.dev.vars'), { force: true })

    // Sandbox/test Paddle key in .env.production while targeting production -> GATE_FAILED & redacted
    const fakeSdbxSecret = 'pdl_sdbx_apikey_testsecret888888'
    writeFileSync(join(appDir, '.env.production'), `PADDLE_API_KEY=${fakeSdbxSecret}\n`, 'utf8')
    const prodBad = await runCli(['project', 'env', 'check', '--env', 'production', '--dir', appDir, '--json'])
    expect(prodBad.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(prodBad.stdout).not.toContain(fakeSdbxSecret)
    const prodBadData = JSON.parse(prodBad.stdout).data as {
      findings: Array<{ code: string }>
      credentials_readiness: {
        google_oauth_callback_url: string
        paddle_webhook_url: string
        paddle_key_prefix_ok: boolean
      }
    }
    expect(prodBadData.credentials_readiness.google_oauth_callback_url).toBe(
      'https://sample-app.example.com/api/auth/google/callback',
    )
    expect(prodBadData.credentials_readiness.paddle_webhook_url).toBe(
      'https://sample-app.example.com/api/billing/webhook',
    )
    expect(prodBadData.findings.some((f) => f.code === 'PADDLE_SANDBOX_KEY_IN_PRODUCTION')).toBe(true)
    expect(prodBadData.credentials_readiness.paddle_key_prefix_ok).toBe(false)
  })

  it('v0.2.5: deploy push --verify runs post-deploy health/lineage verification automatically in one command', async () => {
    let healthStatus = 200
    const server = createServer((req, res) => {
      if (req.url === '/api/health') {
        res.statusCode = healthStatus
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: healthStatus === 200 }))
        return
      }
      res.statusCode = 404
      res.end('Not Found')
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const port = (server.address() as { port: number }).port
    const mockBaseUrl = `http://127.0.0.1:${port}`

    const appDir = await initSampleApp()
    mkdirSync(join(appDir, 'dist'), { recursive: true })
    writeFileSync(join(appDir, 'dist', 'index.html'), '<h1>Fixture</h1>', 'utf8')
    writeFileSync(join(appDir, '.gitignore'), '.aisaas/state/\ndist/\n', 'utf8')
    const cfg = join(appDir, 'wrangler.jsonc')
    writeFileSync(
      cfg,
      readFileSync(cfg, 'utf8').replace('sandbox-sample-app-d1', '12345678-aaaa-bbbb-cccc-1234567890ab'),
      'utf8',
    )
    execSync(
      'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m fixture',
      { cwd: appDir, stdio: 'ignore' },
    )

    const binDir = makeTempDir('aisaas-push-verify-')
    const okBin = join(binDir, 'wrangler-ok.sh')
    writeFileSync(
      okBin,
      `#!/usr/bin/env bash
if [ "$2" = "--dry-run" ]; then cp server/index.ts "$4/index.js"; exit 0; fi
echo "Uploaded sample-app-sandbox (1.00 sec)"
echo "  https://sample-app-sandbox.workers.dev"
echo "Current Version ID: 12345678-aaaa-bbbb-cccc-1234567890ab"
`,
      { mode: 0o755 },
    )

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_WRANGLER_BIN = okBin
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'

      const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(planRes.exitCode).toBe(EXIT_CODES.OK)
      const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id

      // 1. Healthy /api/health -> deploy push --verify succeeds with verification.verified=true
      const pushOk = await runCli([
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
      expect(pushOk.exitCode).toBe(EXIT_CODES.OK)
      const pushOkData = JSON.parse(pushOk.stdout).data as {
        deployed: boolean
        verification: { verified: boolean; health_check: { ok: boolean; status: number } }
      }
      expect(pushOkData.deployed).toBe(true)
      expect(pushOkData.verification.verified).toBe(true)
      expect(pushOkData.verification.health_check.ok).toBe(true)
      expect(pushOkData.verification.health_check.status).toBe(200)

      // 2. Unhealthy /api/health (503) -> deploy push --verify returns GATE_FAILED (DEPLOY_VERIFY_FAILED)
      healthStatus = 503
      const pushFailVerify = await runCli([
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
      expect(pushFailVerify.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const failEnv = JSON.parse(pushFailVerify.stdout) as {
        error: { code: string }
        data: { deployed: boolean; verification: { verified: boolean; health_check: { status: number } } }
      }
      expect(failEnv.error.code).toBe('DEPLOY_VERIFY_FAILED')
      expect(failEnv.data.deployed).toBe(true)
      expect(failEnv.data.verification.verified).toBe(false)
      expect(failEnv.data.verification.health_check.status).toBe(503)
    } finally {
      server.close()
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 15_000)

  it('db.query & db.backup auto-discover newest non-empty wrangler local D1 sqlite, exit 2 on missing DB, and db.seed applies migrations idempotently', async () => {
    const appDir = await initSampleApp()

    // 1. Missing local DB -> exits with INVALID_ARGS (2) and LOCAL_DB_NOT_FOUND for both db.query and db.backup
    const missingQuery = await runCli(['project', 'db', 'query',
      '--env',
      'local',
      '--sql',
      'SELECT 1',
      '--dir',
      appDir,
      '--json',
    ])
    expect(missingQuery.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingQuery.stdout).error.code).toBe('LOCAL_DB_NOT_FOUND')

    const missingBackup = await runCli(['project', 'db', 'backup', '--env', 'local', '--dir', appDir, '--json'])
    expect(missingBackup.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingBackup.stdout).error.code).toBe('LOCAL_DB_NOT_FOUND')

    // 2. Wrangler local D1 auto-discovery ignores 0-byte, -shm, -wal and picks newest non-empty .sqlite
    const miniflareDir = join(
      appDir,
      '.wrangler',
      'state',
      'v3',
      'd1',
      'miniflare-D1DatabaseObject',
    )
    mkdirSync(miniflareDir, { recursive: true })
    const olderDbPath = join(miniflareDir, 'aaa-older.sqlite')
    const newerDbPath = join(miniflareDir, 'bbb-newer.sqlite')
    const emptyDbPath = join(miniflareDir, 'ccc-empty.sqlite')

    const { DatabaseSync } = await import('node:sqlite')
    const olderDb = new DatabaseSync(olderDbPath)
    olderDb.exec('CREATE TABLE probe (source TEXT); INSERT INTO probe VALUES (\'older\');')
    olderDb.close()
    const newerDb = new DatabaseSync(newerDbPath)
    newerDb.exec('CREATE TABLE probe (source TEXT); INSERT INTO probe VALUES (\'newer\');')
    newerDb.close()
    writeFileSync(emptyDbPath, '', 'utf8')
    writeFileSync(`${newerDbPath}-shm`, 'shm-bytes', 'utf8')
    writeFileSync(`${newerDbPath}-wal`, 'wal-bytes', 'utf8')

    const nowSec = Math.floor(Date.now() / 1000)
    utimesSync(olderDbPath, nowSec - 120, nowSec - 120)
    utimesSync(newerDbPath, nowSec - 10, nowSec - 10)
    utimesSync(emptyDbPath, nowSec, nowSec)

    const discoveredQuery = await runCli(['project', 'db', 'query',
      '--env',
      'local',
      '--sql',
      'SELECT source FROM probe',
      '--dir',
      appDir,
      '--json',
    ])
    expect(discoveredQuery.exitCode).toBe(EXIT_CODES.OK)
    const discoveredQueryData = JSON.parse(discoveredQuery.stdout).data as {
      db_path: string
      rows: Array<{ source: string }>
    }
    expect(discoveredQueryData.db_path).toBe(newerDbPath)
    expect(discoveredQueryData.rows).toEqual([{ source: 'newer' }])

    const discoveredBackup = await runCli(['project', 'db', 'backup', '--env', 'local', '--dir', appDir, '--json'])
    expect(discoveredBackup.exitCode).toBe(EXIT_CODES.OK)
    const discoveredBackupData = JSON.parse(discoveredBackup.stdout).data as {
      db_path: string
      source: string
      source_path: string
      created: boolean
    }
    expect(discoveredBackupData.created).toBe(true)
    expect(discoveredBackupData.db_path).toBe(newerDbPath)
    expect(discoveredBackupData.source).toBe('wrangler_d1')
    expect(discoveredBackupData.source_path).toBe(newerDbPath)

    // 3. db.seed --env local applies database/migrations/*.sql idempotently into existing Wrangler D1 sqlite (no split-brain)
    writeFileSync(
      join(appDir, 'database', 'seed.sql'),
      `INSERT OR IGNORE INTO first_party_events (event_id, event_name, visitor_id, path, occurred_at)
VALUES ('ev-seed-1', 'page_view', 'v-1', '/', '2026-12-21T00:00:00.000Z');
`,
      'utf8',
    )
    const seed1 = await runCli(['project', 'db', 'seed', '--env', 'local', '--dir', appDir, '--json'])
    expect(seed1.exitCode).toBe(EXIT_CODES.OK)
    const seed1Data = JSON.parse(seed1.stdout).data as {
      executed: boolean
      db_path: string
      source: string
      migrations_applied: string[]
    }
    expect(seed1Data.executed).toBe(true)
    expect(seed1Data.db_path).toBe(newerDbPath)
    expect(seed1Data.source).toBe('wrangler_d1')
    expect(seed1Data.migrations_applied).toContain('0001_init.sql')

    // Re-running db.seed is idempotent
    const seed2 = await runCli(['project', 'db', 'seed', '--env', 'local', '--dir', appDir, '--json'])
    expect(seed2.exitCode).toBe(EXIT_CODES.OK)

    // db.query reads from the same Wrangler D1 sqlite and sees migrated + seeded first_party_events rows
    const eventsQuery = await runCli(['project', 'db', 'query',
      '--env',
      'local',
      '--sql',
      'SELECT event_id, event_name FROM first_party_events',
      '--dir',
      appDir,
      '--json',
    ])
    expect(eventsQuery.exitCode).toBe(EXIT_CODES.OK)
    const eventsData = JSON.parse(eventsQuery.stdout).data as {
      db_path: string
      source: string
      rows: Array<{ event_id: string; event_name: string }>
    }
    expect(eventsData.db_path).toBe(newerDbPath)
    expect(eventsData.source).toBe('wrangler_d1')
    expect(eventsData.rows).toEqual([{ event_id: 'ev-seed-1', event_name: 'page_view' }])
  })

  it('env.check --env sandbox prioritizes .aisaas/state/releases.json deployed_url over placeholder aisaas.config.ts and env.diff returns environments_diff', async () => {
    const appDir = await initSampleApp()

    // Write releases.json with a real sandbox workers.dev deployed_url and a production workers.dev URL
    mkdirSync(join(appDir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(
      join(appDir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify(
        [
          {
            release_id: 'rel-sb-old',
            project_id: 'sample-app',
            env: 'sandbox',
            commit_sha: '1111111',
            artifact_digest: 'aaa',
            deployed_at: '2026-12-20T00:00:00.000Z',
            deployed_url: 'https://sample-app-sandbox-old.example-account.workers.dev',
          },
          {
            release_id: 'rel-sb-latest',
            project_id: 'sample-app',
            env: 'sandbox',
            commit_sha: '2222222',
            artifact_digest: 'bbb',
            deployed_at: '2026-12-21T00:00:00.000Z',
            deployed_url: 'https://sample-app-sandbox.example-account.workers.dev',
          },
          {
            release_id: 'rel-prod-1',
            project_id: 'sample-app',
            env: 'production',
            commit_sha: '3333333',
            artifact_digest: 'ccc',
            deployed_at: '2026-12-21T00:00:00.000Z',
            deployed_url: 'https://sample-app-prod.example-account.workers.dev',
          },
        ],
        null,
        2,
      ),
      'utf8',
    )

    // Sandbox prioritizes releases.json deployed_url over placeholder aisaas.config.ts
    const sbCheck = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(sbCheck.exitCode).toBe(EXIT_CODES.OK)
    const sbCreds = JSON.parse(sbCheck.stdout).data.credentials_readiness as {
      base_url: string
      google_oauth_callback_url: string
      paddle_webhook_url: string
    }
    expect(sbCreds.base_url).toBe('https://sample-app-sandbox.example-account.workers.dev')
    expect(sbCreds.google_oauth_callback_url).toBe(
      'https://sample-app-sandbox.example-account.workers.dev/api/auth/google/callback',
    )
    expect(sbCreds.paddle_webhook_url).toBe(
      'https://sample-app-sandbox.example-account.workers.dev/api/billing/webhook',
    )

    // Production still prioritizes aisaas.config.ts custom domain over releases.json
    const prodCheck = await runCli(['project', 'env', 'check', '--env', 'production', '--dir', appDir, '--json'])
    expect(prodCheck.exitCode).toBe(EXIT_CODES.OK)
    const prodCreds = JSON.parse(prodCheck.stdout).data.credentials_readiness as { base_url: string }
    expect(prodCreds.base_url).toBe('https://sample-app.example.com')

    // env.diff surfaces cross-env drift in environments_diff
    const wranglerPath = join(appDir, 'wrangler.jsonc')
    writeFileSync(
      wranglerPath,
      JSON.stringify(
        {
          name: 'sample-app',
          d1_databases: [{ binding: 'DB', database_name: 'sample-local-db', database_id: 'local-d1' }],
          r2_buckets: [{ binding: 'STORAGE', bucket_name: 'sample-local-r2' }],
          vars: { ENVIRONMENT: 'local', LOCAL_ONLY_FLAG: '1' },
          env: {
            sandbox: {
              name: 'sample-app-sandbox',
              d1_databases: [{ binding: 'DB', database_name: 'sample-sandbox-db', database_id: 'sandbox-d1' }],
              r2_buckets: [{ binding: 'STORAGE', bucket_name: 'sample-sandbox-r2' }],
              vars: { ENVIRONMENT: 'sandbox', SANDBOX_ONLY_FLAG: '1' },
            },
            production: {
              name: 'sample-app-prod',
              d1_databases: [{ binding: 'DB', database_name: 'sample-prod-db', database_id: 'prod-d1' }],
              r2_buckets: [{ binding: 'STORAGE', bucket_name: 'sample-prod-r2' }],
              vars: { ENVIRONMENT: 'production', PROD_ONLY_FLAG: '1' },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const diffRes = await runCli(['project', 'env', 'diff', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(diffRes.exitCode).toBe(EXIT_CODES.OK)
    const diffData = JSON.parse(diffRes.stdout).data as {
      env: string
      in_sync: boolean
      environments_diff: {
        only_in_local: string[]
        only_in_sandbox: string[]
        only_in_production: string[]
        shared_var_keys: string[]
        d1_bindings_by_env: Record<string, Array<{ binding: string; database_name: string | null; database_id: string | null }>>
        r2_bindings_by_env: Record<string, Array<{ binding: string; bucket_name: string | null }>>
      }
    }
    expect(diffData.environments_diff.only_in_local).toEqual(['LOCAL_ONLY_FLAG'])
    expect(diffData.environments_diff.only_in_sandbox).toEqual(['SANDBOX_ONLY_FLAG'])
    expect(diffData.environments_diff.only_in_production).toEqual(['PROD_ONLY_FLAG'])
    expect(diffData.environments_diff.shared_var_keys).toEqual(['ENVIRONMENT'])
    expect(diffData.environments_diff.d1_bindings_by_env.local).toEqual([
      { binding: 'DB', database_name: 'sample-local-db', database_id: 'local-d1' },
    ])
    expect(diffData.environments_diff.d1_bindings_by_env.sandbox).toEqual([
      { binding: 'DB', database_name: 'sample-sandbox-db', database_id: 'sandbox-d1' },
    ])
    expect(diffData.environments_diff.r2_bindings_by_env.production).toEqual([
      { binding: 'STORAGE', bucket_name: 'sample-prod-r2' },
    ])
  })

  it('TK-4975f02fc8bb: runWranglerWithAuthFallback & db migrate (--env sandbox|production) enforce non-interactive stdin/CI/-y, fallback on older wrangler, and report applied counts', async () => {
    const binDir = makeTempDir('aisaas-db-noninteractive-')

    // 1. Verify runWranglerWithAuthFallback enforces CI=true (even if env.CI is empty) and closes stdin (immediate EOF, never blocks)
    const stdinCheckWrangler = join(binDir, 'wrangler-stdin-check.sh')
    writeFileSync(
      stdinCheckWrangler,
      `#!/usr/bin/env bash
if [ "\${CI:-}" != "true" ]; then
  echo "expected CI=true, got '\${CI:-}'" >&2
  exit 11
fi
if [ -t 0 ]; then
  echo "stdin must not be a TTY" >&2
  exit 12
fi
# Read from stdin; with closed stdin (/dev/null) this returns EOF immediately without blocking
if IFS= read -r line; then
  echo "stdin-data:$line"
else
  echo "stdin-eof:ok"
fi
exit 0
`,
      { mode: 0o755 },
    )

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevCi = process.env.CI
    const prevApprove = process.env.AISAAS_DEPLOY_APPROVAL_TOKEN
    try {
      process.env.AISAAS_WRANGLER_BIN = stdinCheckWrangler
      process.env.CI = ''

      const noInputRes = runWranglerWithAuthFallback(['whoami'], {
        cwd: binDir,
        env: { ...process.env, CI: '' },
        timeoutMs: 10_000,
      })
      expect(noInputRes.status).toBe(0)
      expect(noInputRes.stdout.trim()).toBe('stdin-eof:ok')

      // Passing explicit input still pipes cleanly (e.g. secret put)
      const withInputRes = runWranglerWithAuthFallback(['secret', 'put', 'FOO'], {
        cwd: binDir,
        input: 'secret-val\n',
        timeoutMs: 10_000,
      })
      expect(withInputRes.status).toBe(0)
      expect(withInputRes.stdout.trim()).toBe('stdin-data:secret-val')

      // 2. db migrate --env sandbox passes -y + CI=true + closed stdin and reports applied_count & wrangler_applied_count
      const appDir = await initSampleApp()
      const argLog = join(binDir, 'migrate-args.log')
      const modernWrangler = join(binDir, 'wrangler-modern.sh')
      writeFileSync(
        modernWrangler,
        `#!/usr/bin/env bash
if [ "\${CI:-}" != "true" ]; then
  echo "CI=true required" >&2
  exit 21
fi
if [ -t 0 ]; then
  echo "stdin must be closed" >&2
  exit 22
fi
# Verify stdin hits EOF immediately
if IFS= read -r _; then
  echo "unexpected stdin data" >&2
  exit 23
fi
echo "$*" >> "${argLog}"
cat <<'EOF'
Migrations to be applied:
┌───────────────┐
│ name          │
├───────────────┤
│ 0001_init.sql │
└───────────────┘
│ 0001_init.sql │ ✅ │
EOF
exit 0
`,
        { mode: 0o755 },
      )

      process.env.AISAAS_WRANGLER_BIN = modernWrangler
      const sbxRes = await runCli(['project', 'db', 'migrate', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(sbxRes.exitCode).toBe(EXIT_CODES.OK)
      const sbxData = JSON.parse(sbxRes.stdout).data as {
        mode: string
        wrangler_applied: boolean
        applied: string[]
        applied_count: number
        total_applied: number
        wrangler_applied_count: number
        command: string[]
      }
      expect(sbxData.mode).toBe('wrangler_d1_remote')
      expect(sbxData.wrangler_applied).toBe(true)
      expect(sbxData.command).toContain('-y')
      expect(sbxData.applied_count).toBe(sbxData.applied.length)
      expect(sbxData.applied_count).toBeGreaterThanOrEqual(1)
      expect(sbxData.total_applied).toBeGreaterThanOrEqual(1)
      expect(sbxData.wrangler_applied_count).toBe(1)

      // 3. db migrate --env production with older wrangler rejecting `-y` retries cleanly without `-y` and reports 0 when already up-to-date
      const legacyArgLog = join(binDir, 'legacy-args.log')
      const legacyWrangler = join(binDir, 'wrangler-legacy.sh')
      writeFileSync(
        legacyWrangler,
        `#!/usr/bin/env bash
echo "$*" >> "${legacyArgLog}"
for arg in "$@"; do
  if [ "$arg" = "-y" ]; then
    echo "✘ [ERROR] Unknown argument: y" >&2
    exit 1
  fi
done
if [ "\${CI:-}" != "true" ]; then
  echo "CI=true required" >&2
  exit 31
fi
echo "✅ No migrations to apply!"
exit 0
`,
        { mode: 0o755 },
      )

      process.env.AISAAS_WRANGLER_BIN = legacyWrangler
      process.env.AISAAS_DEPLOY_APPROVAL_TOKEN = 'test-prod-approval-token'
      const prodRes = await runCli(['project', 'db', 'migrate', '--env', 'production', '--yes', '--dir', appDir, '--json'])
      expect(prodRes.exitCode).toBe(EXIT_CODES.OK)
      const prodData = JSON.parse(prodRes.stdout).data as {
        mode: string
        wrangler_applied: boolean
        applied_count: number
        wrangler_applied_count: number
        command: string[]
      }
      expect(prodData.mode).toBe('wrangler_d1_remote')
      expect(prodData.wrangler_applied).toBe(true)
      expect(prodData.wrangler_applied_count).toBe(0)
      expect(prodData.command).not.toContain('-y')
      const legacyCalls = readFileSync(legacyArgLog, 'utf8').trim().split('\n')
      expect(legacyCalls.length).toBe(2)
      expect(legacyCalls[0]).toContain('-y')
      expect(legacyCalls[1]).not.toContain('-y')
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevCi === undefined) delete process.env.CI
      else process.env.CI = prevCi
      if (prevApprove === undefined) delete process.env.AISAAS_DEPLOY_APPROVAL_TOKEN
      else process.env.AISAAS_DEPLOY_APPROVAL_TOKEN = prevApprove
    }
  })

  it('B02: deploy push enforces shared assessDeployPlan project mismatch check', async () => {
    const appDir = await initSampleApp()
    const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
    expect(planRes.exitCode).toBe(EXIT_CODES.OK)
    const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id

    const planPath = join(appDir, '.aisaas', 'state', 'plans', `${planId}.json`)
    const planJson = JSON.parse(readFileSync(planPath, 'utf8')) as Record<string, unknown>
    planJson.project_id = 'other-project'
    writeFileSync(planPath, JSON.stringify(planJson, null, 2), 'utf8')

    const pushRes = await runCli([
      'project', 'deploy',
      'push',
      '--env',
      'sandbox',
      '--plan',
      planId,
      '--dry-run',
      '--dir',
      appDir,
      '--json',
    ])
    expect(pushRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(pushRes.stdout).error.code).toBe('PLAN_PROJECT_MISMATCH')
  })

  it('P1: deploy push & db migrate report accurate remote_applied, and local migrate/seed forward --config to migrations_dir', async () => {
    const appDir = await initSampleApp()
    mkdirSync(join(appDir, 'dist'), { recursive: true })
    writeFileSync(join(appDir, 'dist', 'index.html'), '<h1>Fixture</h1>\n', 'utf8')
    writeFileSync(join(appDir, '.gitignore'), '.aisaas/state/\ndist/\n', 'utf8')
    const cfgPath = join(appDir, 'wrangler.jsonc')
    writeFileSync(
      cfgPath,
      readFileSync(cfgPath, 'utf8').replace('sandbox-sample-app-d1', '12345678-aaaa-bbbb-cccc-1234567890ab'),
      'utf8',
    )
    execSync(
      'git init -b main && git add . && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m fixture',
      { cwd: appDir, stdio: 'ignore' },
    )

    const binDir = makeTempDir('aisaas-p1-remote-applied-')
    const okBin = join(binDir, 'wrangler-ok.sh')
    writeFileSync(
      okBin,
      `#!/usr/bin/env bash
if [ "$1" = "deploy" ] && [ "$2" = "--dry-run" ]; then cp server/index.ts "$4/index.js"; exit 0; fi
if [ "$1" = "d1" ]; then echo "Applied 1 migration"; exit 0; fi
echo "Uploaded sample-app-sandbox (0.20 sec)"
echo "  https://sample-app-sandbox.workers.dev"
echo "Current Version ID: 12345678-aaaa-bbbb-cccc-1234567890ab"
exit 0
`,
      { mode: 0o755 },
    )

    const prevForce = process.env.AISAAS_DEPLOY_FORCE_EXEC
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_WRANGLER_BIN = okBin
      process.env.AISAAS_DEPLOY_FORCE_EXEC = '1'

      const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(planRes.exitCode).toBe(EXIT_CODES.OK)
      const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id

      // 1. deploy push --simulate reports simulated=true and remote_applied=false (both data and envelope.execution)
      const simPush = await runCli([
        'project', 'deploy',
        'push',
        '--env',
        'sandbox',
        '--plan',
        planId,
        '--simulate',
        '--dir',
        appDir,
        '--json',
      ])
      expect(simPush.exitCode).toBe(EXIT_CODES.OK)
      const simEnv = JSON.parse(simPush.stdout)
      expect(simEnv.data.simulated).toBe(true)
      expect(simEnv.data.remote_applied).toBe(false)
      expect(simEnv.execution.remote_applied).toBe(false)

      // 2. Real deploy push reports simulated=false and remote_applied=true (both data and envelope.execution)
      const realPush = await runCli([
        'project', 'deploy',
        'push',
        '--env',
        'sandbox',
        '--plan',
        planId,
        '--dir',
        appDir,
        '--json',
      ])
      expect(realPush.exitCode).toBe(EXIT_CODES.OK)
      const realEnv = JSON.parse(realPush.stdout)
      expect(realEnv.data.simulated).toBe(false)
      expect(realEnv.data.remote_applied).toBe(true)
      expect(realEnv.execution.remote_applied).toBe(true)

      // 3. db migrate remote reports remote_applied=true; local reports remote_applied=false
      const remoteMig = await runCli(['project', 'db', 'migrate', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(remoteMig.exitCode).toBe(EXIT_CODES.OK)
      const remoteMigEnv = JSON.parse(remoteMig.stdout)
      expect(remoteMigEnv.data.remote_applied).toBe(true)
      expect(remoteMigEnv.execution.remote_applied).toBe(true)

      const localMig = await runCli(['project', 'db', 'migrate', '--env', 'local', '--dir', appDir, '--json'])
      expect(localMig.exitCode).toBe(EXIT_CODES.OK)
      const localMigEnv = JSON.parse(localMig.stdout)
      expect(localMigEnv.data.remote_applied).toBe(false)
      expect(localMigEnv.execution.remote_applied).toBe(false)

      // 4. applyLocalMigrationsBestEffort respects --config migrations_dir in local migrate & seed
      const customApp = await initSampleApp()
      mkdirSync(join(customApp, 'custom-migrations'), { recursive: true })
      writeFileSync(
        join(customApp, 'custom-migrations', '0001_custom_tbl.sql'),
        'CREATE TABLE custom_cfg_items (id TEXT PRIMARY KEY, label TEXT);\n',
        'utf8',
      )
      writeFileSync(
        join(customApp, 'wrangler.custom.jsonc'),
        JSON.stringify(
          {
            name: 'custom-cfg-app',
            d1_databases: [
              {
                binding: 'DB',
                database_name: 'custom-local-db',
                database_id: 'local-custom-d1',
                migrations_dir: 'custom-migrations',
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      )
      writeFileSync(
        join(customApp, 'database', 'seed.sql'),
        `INSERT INTO custom_cfg_items (id, label) VALUES ('c1', 'from-custom-config');\n`,
        'utf8',
      )
      const customSeed = await runCli([
        'project',
        'db',
        'seed',
        '--env',
        'local',
        '--config',
        'wrangler.custom.jsonc',
        '--dir',
        customApp,
        '--json',
      ])
      expect(customSeed.exitCode).toBe(EXIT_CODES.OK)
      const seedData = JSON.parse(customSeed.stdout).data as { migrations_applied: string[] }
      expect(seedData.migrations_applied).toContain('0001_custom_tbl.sql')

      const qCustom = await runCli([
        'project',
        'db',
        'query',
        '--env',
        'local',
        '--sql',
        'SELECT id, label FROM custom_cfg_items',
        '--dir',
        customApp,
        '--json',
      ])
      expect(qCustom.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(qCustom.stdout).data.rows).toEqual([{ id: 'c1', label: 'from-custom-config' }])
    } finally {
      if (prevForce === undefined) delete process.env.AISAAS_DEPLOY_FORCE_EXEC
      else process.env.AISAAS_DEPLOY_FORCE_EXEC = prevForce
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  }, 25_000)
})
