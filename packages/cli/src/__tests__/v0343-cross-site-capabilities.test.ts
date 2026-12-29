import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import {
  extractExpiringSoonCredentials,
  normalizeCredentialExpiresAt,
} from '../core/credential-vault.js'
import { resolveTemplatesDir } from '../core/constants.js'
import { runCli } from '../index.js'
import {
  evaluatePostUpgradeQuotaUplift,
  runEntitlementBillingSuite,
  type BillingAutoDetectResult,
} from '../services/project/qa-billing.js'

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

describe('v0.3.43 cross-site capabilities (gitignore gate, deploy ship walkthrough, quota uplift, cred expiry, 14-skill copy)', () => {
  it('1. templates/game-portal/gitignore.template includes .aisaas/walkthrough* and project verify enforces git.runtime_gitignore', async () => {
    const tplPath = resolve(resolveTemplatesDir(), 'game-portal', 'gitignore.template')
    const tplText = readFileSync(tplPath, 'utf8')
    expect(tplText).toContain('.aisaas/walkthrough*')
    expect(tplText).toContain('.aisaas/screenshots*')

    const root = makeTempDir('aisaas-v0343-gitignore-')
    const appDir = join(root, 'demo-gi')
    const initRes = await runCli(['project', 'init', 'demo-gi', '--dir', appDir, '--json'])
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // Complete .gitignore passes git.runtime_gitignore
    const okVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(okVerify.exitCode).toBe(EXIT_CODES.OK)
    const okChecks = JSON.parse(okVerify.stdout).data.checks as Array<{
      id: string
      passed: boolean
    }>
    expect(okChecks.find((c) => c.id === 'git.runtime_gitignore')?.passed).toBe(true)

    // Stripping .aisaas/walkthrough/ from .gitignore fails git.runtime_gitignore
    writeFileSync(join(appDir, '.gitignore'), 'node_modules/\ndist/\n', 'utf8')
    const failVerify = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(failVerify.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const failChecks = JSON.parse(failVerify.stdout).data.checks as Array<{
      id: string
      passed: boolean
      message: string
    }>
    const giCheck = failChecks.find((c) => c.id === 'git.runtime_gitignore')
    expect(giCheck?.passed).toBe(false)
    expect(giCheck?.message).toContain('.aisaas/walkthrough/')
  })

  it('2. deploy ship exposes --walkthrough & --skip-walkthrough and plans targeted walkthrough for production / --walkthrough', async () => {
    const schemaRes = await runCli(['schema', 'project deploy ship', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const props = JSON.parse(schemaRes.stdout).data.command.inputSchema.properties
    expect(props.walkthrough).toBeDefined()
    expect(props['skip-walkthrough']).toBeDefined()

    const root = makeTempDir('aisaas-v0343-ship-wt-')
    const appDir = join(root, 'ship-wt-app')
    const initRes = await runCli(['project', 'init', 'ship-wt-app', '--dir', appDir, '--json'])
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    // Production dry-run includes walkthrough step by default
    const prodDry = await runCli([
      'project', 'deploy',
      'ship',
      '--project',
      'ship-wt-app',
      '--env',
      'production',
      '--dir',
      appDir,
      '--dry-run',
      '--json',
    ])
    expect(prodDry.exitCode).toBe(EXIT_CODES.OK)
    const prodSteps = JSON.parse(prodDry.stdout).data.steps as Array<{
      step: string
      status: string
      reason?: string
    }>
    expect(prodSteps.find((s) => s.step === 'walkthrough')).toMatchObject({
      step: 'walkthrough',
      status: 'skipped',
      reason: 'dry_run',
    })

    // --skip-walkthrough marks skip_walkthrough_flag
    const skipDry = await runCli([
      'project', 'deploy',
      'ship',
      '--project',
      'ship-wt-app',
      '--env',
      'production',
      '--dir',
      appDir,
      '--skip-walkthrough',
      '--dry-run',
      '--json',
    ])
    expect(skipDry.exitCode).toBe(EXIT_CODES.OK)
    const skipSteps = JSON.parse(skipDry.stdout).data.steps as Array<{
      step: string
      status: string
      reason?: string
    }>
    expect(skipSteps.find((s) => s.step === 'walkthrough')).toMatchObject({
      step: 'walkthrough',
      status: 'skipped',
      reason: 'skip_walkthrough_flag',
    })

    // Sandbox --walkthrough opts in
    const sbxDry = await runCli([
      'project', 'deploy',
      'ship',
      '--project',
      'ship-wt-app',
      '--env',
      'sandbox',
      '--dir',
      appDir,
      '--walkthrough',
      '--dry-run',
      '--json',
    ])
    expect(sbxDry.exitCode).toBe(EXIT_CODES.OK)
    const sbxSteps = JSON.parse(sbxDry.stdout).data.steps as Array<{ step: string }>
    expect(sbxSteps.some((s) => s.step === 'walkthrough')).toBe(true)
  })

  it('3. qa billing post_upgrade_quota_uplift (mem-5b5d67d074a1) catches stale free 5/day caps and 429s after upgrade', async () => {
    // Regression case: AngleCue-style Pro user stuck at free 5/day limit
    const stuckCap = evaluatePostUpgradeQuotaUplift({
      baseline: { status: 200, pro: false, daily_limit: 5, unlimited: false },
      afterUpgrade: { status: 200, pro: true, daily_limit: 5, unlimited: false },
      billingSuite: 'entitlement',
    })
    expect(stuckCap.id).toBe('post_upgrade_quota_uplift')
    expect(stuckCap.passed).toBe(false)
    expect(stuckCap.detail).toContain('baseline=5, after=5')

    // Regression case: tool/quota probe still returns 429 after upgrade
    const stuck429 = evaluatePostUpgradeQuotaUplift({
      baseline: { status: 200, pro: false, daily_limit: 5, unlimited: false, quota_probe_status: 429 },
      afterUpgrade: {
        status: 200,
        pro: true,
        daily_limit: 500,
        unlimited: false,
        quota_probe_status: 429,
        quota_probe_error: 'daily_limit_exceeded',
      },
      billingSuite: 'entitlement',
    })
    expect(stuck429.passed).toBe(false)
    expect(stuck429.status_code).toBe(429)

    // Healthy uplift: unlimited or higher limit + HTTP 200
    const lifted = evaluatePostUpgradeQuotaUplift({
      baseline: { status: 200, pro: false, daily_limit: 5, unlimited: false },
      afterUpgrade: { status: 200, pro: true, daily_limit: 500, unlimited: true, quota_probe_status: 200 },
      billingSuite: 'entitlement',
    })
    expect(lifted.passed).toBe(true)

    // End-to-end suite check with mocked fetch and --quota-path
    let isPro = false
    const mockFetch: typeof fetch = async (input, init) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const headers = new Headers(init?.headers)
      if (u.pathname === '/api/account/me') {
        if (!headers.get('cookie')) return new Response('unauth', { status: 401 })
        return Response.json({ pro: isPro, active_plan: isPro ? 'pro_monthly' : null })
      }
      if (u.pathname === '/api/quota') {
        return Response.json(
          { daily_limit: isPro ? 500 : 5, unlimited: isPro },
          { status: 200 },
        )
      }
      if (u.pathname === '/api/billing/checkout' && (!init?.method || init.method === 'GET')) {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } })
      }
      if (u.pathname === '/api/billing/webhook') {
        const sig = headers.get('paddle-signature') ?? ''
        const rawBody = typeof init?.body === 'string' ? init.body : ''
        if (rawBody.includes('badsig')) return new Response('bad sig', { status: 401 })
        const ev = JSON.parse(rawBody) as { event_type?: string }
        if (ev.event_type === 'transaction.completed') isPro = true
        if (ev.event_type === 'adjustment.updated') isPro = false
        return Response.json({ ok: true, sig: Boolean(sig) })
      }
      return new Response('not found', { status: 404 })
    }

    const fakeDetected: BillingAutoDetectResult = {
      app_slug: 'anglecue-test',
      commerce_mode: 'kit_commerce',
      credits_enabled: false,
      billing_suite: 'entitlement',
      credits_wiring_missing: [],
      credits_capability: {
        declared: false,
        enabled_in_config: false,
        enabled_in_profile: false,
        has_manifest: false,
        installed: false,
        route_wired: false,
        runtime_verified: false,
        state: 'not_declared',
        missing: [],
        divergence: [],
      },
      has_lifetime_plan: false,
      session_hash_mode: 'raw_sha256',
      wrangler_config: 'wrangler.jsonc',
      secondary_web_config: null,
      d1_database_name: 'db',
      migrations_dir: null,
      cookie_name: 'mp',
      account_status_path: '/api/account/me',
      credits_path: '/api/credits',
      checkout_path: '/api/billing/checkout',
      webhook_path: '/api/billing/webhook',
      pro_status_path: null,
      health_candidates: ['/healthz'],
      partial_refund_minor_cents: 750,
      expected_welcome_credits: 0,
      pricing_ladder: {
        applicable: false,
        passed: true,
        skipped: true,
        subscriptions: [],
        topups: [],
        inversions: [],
        message: 'ok',
      },
      exhausted_credits_contract: {
        detected: false,
        http_statuses: [],
        uses_402: false,
        uses_429_limit_scope_credits: false,
        note: 'ok',
      },
    }

    const steps = await runEntitlementBillingSuite({
      baseUrl: 'https://sandbox.example.invalid',
      detected: fakeDetected,
      authHeaders: { cookie: 'mp=test' },
      userId: 'acct_1',
      proPrice: 'pri_pro',
      lifetimePrice: 'pri_life',
      quotaPath: '/api/quota',
      fetchImpl: mockFetch,
    })
    const upliftStep = steps.find((s) => s.id === 'post_upgrade_quota_uplift')
    expect(upliftStep?.passed).toBe(true)
    expect(upliftStep?.detail).toContain('unlimited=true')
  })

  it('4. console cred set --expires-at forwards ISO expiry, cred list/check & doctor --remote surface expiring_soon (<=14d), offline doctor makes 0 network calls', async () => {
    expect(normalizeCredentialExpiresAt('2027-01-10')).toBe('2027-01-10T23:59:59.000Z')
    expect(normalizeCredentialExpiresAt('2027-02-30')).toBeNull()
    expect(normalizeCredentialExpiresAt('not-a-date')).toBeNull()

    const nowMs = Date.parse('2026-12-26T00:00:00.000Z')
    const soonIso = '2027-01-05T00:00:00.000Z' // 10 days away
    const farIso = '2027-03-01T00:00:00.000Z' // >14 days away
    const extracted = extractExpiringSoonCredentials(
      [
        { cred_key: 'npm_token', label: 'npm', expires_at: soonIso, status: 'healthy' },
        { cred_key: 'bing_api_key', label: 'Bing', expires_at: farIso, status: 'healthy' },
      ],
      { nowMs },
    )
    expect(extracted).toHaveLength(1)
    expect(extracted[0]?.cred_key).toBe('npm_token')
    expect(extracted[0]?.days_remaining).toBe(10)
    expect(extracted[0]?.expired).toBe(false)

    // Mock Console server
    let receivedPutBody: Record<string, unknown> | null = null
    let credentialRequestsCount = 0
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (u.pathname === '/v1/sdk-policy') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            policy: {
              schema_version: 1,
              updated_at: '2026-12-26T00:00:00.000Z',
              packages: {
                '@aisaaskit/cli': { latest: '0.3.43', recommended: '0.3.43', min_required: '0.1.0', blocked_versions: [] },
                '@aisaaskit/core': { latest: '0.3.43', recommended: '0.3.43', min_required: '0.1.0', blocked_versions: [] },
                '@aisaaskit/kit': { latest: '0.3.43', recommended: '0.3.43', min_required: '0.1.0', blocked_versions: [] },
              },
            },
          }),
        )
        return
      }
      if (req.method === 'PUT' && u.pathname === '/v1/control/credentials') {
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          receivedPutBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, credential: receivedPutBody }))
        })
        return
      }
      if (req.method === 'GET' && u.pathname === '/v1/control/credentials') {
        credentialRequestsCount++
        const soon = new Date(Date.now() + 7 * 86_400_000).toISOString()
        const far = new Date(Date.now() + 45 * 86_400_000).toISOString()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            credentials: [
              { cred_key: 'npm_token', label: 'npm token', expires_at: soon, status: 'healthy' },
              { cred_key: 'bing_api_key', label: 'Bing', expires_at: far, status: 'healthy' },
            ],
          }),
        )
        return
      }
      if (req.method === 'POST' && u.pathname === '/v1/control/credentials/check') {
        const soon = new Date(Date.now() + 5 * 86_400_000).toISOString()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            healthy: 1,
            expired: 0,
            credentials: [{ cred_key: 'npm_token', label: 'npm token', expires_at: soon, status: 'healthy' }],
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      // 4a. console cred set --expires-at
      const setRes = await runCli([
        'console',
        'cred',
        'set',
        '--key',
        'npm_token',
        '--value',
        'test_tok_val',
        '--expires-at',
        '2027-01-10',
        '--url',
        baseUrl,
        '--token',
        'test-token',
        '--allow-insecure-http',
        '--json',
      ])
      expect(setRes.exitCode).toBe(EXIT_CODES.OK)
      expect(receivedPutBody).toMatchObject({
        cred_key: 'npm_token',
        expires_at: '2027-01-10T23:59:59.000Z',
      })

      // 4b. invalid --expires-at rejected cleanly
      const badExp = await runCli([
        'console',
        'cred',
        'set',
        '--key',
        'npm_token',
        '--value',
        'test_tok_val',
        '--expires-at',
        'invalid-date',
        '--url',
        baseUrl,
        '--token',
        'test-token',
        '--allow-insecure-http',
        '--json',
      ])
      expect(badExp.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

      // 4c. console cred list & check return expiring_soon
      const listRes = await runCli([
        'console',
        'cred',
        'list',
        '--url',
        baseUrl,
        '--token',
        'test-token',
        '--allow-insecure-http',
        '--json',
      ])
      expect(listRes.exitCode).toBe(EXIT_CODES.OK)
      const listData = JSON.parse(listRes.stdout).data
      expect(listData.expiring_soon_count).toBe(1)
      expect(listData.expiring_soon[0].cred_key).toBe('npm_token')

      const checkRes = await runCli([
        'console',
        'cred',
        'check',
        '--url',
        baseUrl,
        '--token',
        'test-token',
        '--allow-insecure-http',
        '--json',
      ])
      expect(checkRes.exitCode).toBe(EXIT_CODES.OK)
      const checkData = JSON.parse(checkRes.stdout).data
      expect(checkData.expiring_soon_count).toBe(1)
      expect(checkData.expiring_soon[0].cred_key).toBe('npm_token')

      // 4d. Offline doctor makes ZERO credential network calls
      const beforeOfflineCount = credentialRequestsCount
      const offlineDir = makeTempDir('aisaas-doc-offline-')
      const offDoc = await runCli(['doctor', '--dir', offlineDir, '--scope', 'sdk', '--json'])
      expect(offDoc.exitCode).toBe(EXIT_CODES.OK)
      expect(credentialRequestsCount).toBe(beforeOfflineCount)

      // 4e. doctor --remote surfaces expiring_soon
      const remDoc = await runCli([
        'doctor',
        '--dir',
        offlineDir,
        '--remote',
        '--url',
        baseUrl,
        '--token',
        'test-token',
        '--allow-insecure-http',
        '--json',
      ])
      const remEnv = JSON.parse(remDoc.stdout)
      expect(remEnv.data.expiring_soon_count).toBe(1)
      expect(remEnv.data.expiring_soon[0].cred_key).toBe('npm_token')
      expect(remEnv.data.details.credentials.expiring_soon_count).toBe(1)
    } finally {
      server.close()
    }
  })

  it('5. meta.gate schema summary references 14-skill (not 16-skill)', async () => {
    const res = await runCli(['schema', 'ops meta gate', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const summary = String(JSON.parse(res.stdout).data.command.summary)
    expect(summary).toContain('14-skill')
    expect(summary).not.toContain('16-skill')
  })
})
