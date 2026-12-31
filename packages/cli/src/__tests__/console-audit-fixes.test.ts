import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SDK_VERSION_POLICY, EXIT_CODES } from '@aisaaskit/contracts'
import { normalizeFlags, parseArgv } from '../core/argv.js'
import { extractExpiringSoonCredentials } from '../core/credential-vault.js'
import {
  applyContextProfileToEnv,
  loadGlobalConfig,
  resolveActiveWorkspaceId,
  upsertContextProfile,
} from '../core/context-store.js'
import { BLOCKED_CRED_EXEC_ENV_KEYS } from '../core/dashboard-client.js'
import { runCli } from '../index.js'
import {
  buildDevVarsExample,
  patchControlWranglerJsonc,
  PROD_D1_PLACEHOLDER,
  SANDBOX_D1_PLACEHOLDER,
} from '../services/console/console.js'
import {
  collectVaultSecretRedactions,
  redactCredExecOutput,
} from '../services/console/console-vault.js'
import { normalizeWorkspaceBillingPayload } from '../services/console/workspace.js'

const tempDirs: string[] = []
const TRACKED_ENV_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
  'AISAAS_HOME_DIR',
  'AISAAS_CONFIG_DIR',
  'AISAAS_CONTEXT',
  'AISAAS_WORKSPACE',
  'AISAAS_BOOTSTRAPPED_WORKSPACE',
  'AISAAS_BOOTSTRAPPED_URL',
  'AISAAS_BOOTSTRAPPED_TOKEN',
  'AISAAS_ENV',
  'AISAAS_CONSOLE_ENV',
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'DASHBOARD_URL',
  'DASHBOARD_PROD_URL',
  'DASHBOARD_SANDBOX_URL',
  'DASHBOARD_API_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
  'AISAAS_WRANGLER_BIN',
  'LD_LIBRARY_PATH',
  'DYLD_LIBRARY_PATH',
  'SHELLOPTS',
  'PS4',
  'PYTHONPATH',
  'PROMPT_COMMAND',
] as const

const savedEnv: Record<string, string | undefined> = {}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  for (const key of TRACKED_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  const fakeHome = makeTempDir('aisaas-console-audit-home-')
  process.env.HOME = fakeHome
  process.env.AISAAS_HOME_DIR = fakeHome
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const key of TRACKED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('1. P0-11/P0-12/P1: console init / status / deploy self-hosted scaffold fixes', () => {
  it('patchControlWranglerJsonc keeps only primary DB binding and strips SITE_DB_*, OPENSEO_DB, and CF_ACCOUNT_ID', () => {
    const raw = `{
      "name": "aisaas-dashboard-sandbox",
      "account_id": "author-private-acct-001",
      "vars": {
        "CF_ACCOUNT_ID": "author-private-acct-001",
        "CLOUDFLARE_ACCOUNT_ID": "author-private-acct-002",
        "DOCS_URL": "https://docs.example.com"
      },
      "d1_databases": [
        { "binding": "SITE_DB_WAC", "database_name": "wac-db", "database_id": "aaaa-1111" },
        { "binding": "DB", "database_name": "aisaas-dashboard-sandbox", "database_id": "bbbb-2222", "migrations_dir": "database/migrations" },
        { "binding": "OPENSEO_DB", "database_name": "openseo-db", "database_id": "cccc-3333" }
      ],
      "env": {
        "production": {
          "name": "aisaas-dashboard",
          "account_id": "author-prod-acct-999",
          "vars": {
            "CF_ACCOUNT_ID": "author-prod-acct-999",
            "PUBLIC_BASE_URL": "https://console.example.com"
          },
          "d1_databases": [
            { "binding": "DB", "database_name": "aisaas-dashboard-prod", "database_id": "dddd-4444", "migrations_dir": "database/migrations" },
            { "binding": "SITE_DB_CHAOS", "database_name": "chaos-db", "database_id": "eeee-5555" },
            { "binding": "OPENSEO_DB", "database_name": "openseo-prod", "database_id": "ffff-6666" }
          ]
        }
      }
    }`

    const patched = JSON.parse(
      patchControlWranglerJsonc(raw, {
        name: 'acme-console',
        domain: 'console.acme.io',
        sandboxDomain: null,
      }),
    )

    expect(patched.account_id).toBeUndefined()
    expect(patched.vars.CF_ACCOUNT_ID).toBeUndefined()
    expect(patched.vars.CLOUDFLARE_ACCOUNT_ID).toBeUndefined()
    expect(patched.vars.DOCS_URL).toBe('https://docs.example.com')
    expect(patched.d1_databases).toEqual([
      {
        binding: 'DB',
        database_name: 'acme-console-sandbox',
        database_id: SANDBOX_D1_PLACEHOLDER,
        migrations_dir: 'database/migrations',
      },
    ])

    expect(patched.env.production.account_id).toBeUndefined()
    expect(patched.env.production.vars.CF_ACCOUNT_ID).toBeUndefined()
    expect(patched.env.production.vars.PUBLIC_BASE_URL).toBe('https://console.example.com')
    expect(patched.env.production.d1_databases).toEqual([
      {
        binding: 'DB',
        database_name: 'acme-console-prod',
        database_id: PROD_D1_PLACEHOLDER,
        migrations_dir: 'database/migrations',
      },
    ])
  })

  it('buildDevVarsExample includes all required production secrets', () => {
    const content = buildDevVarsExample()
    for (const key of [
      'DASHBOARD_API_TOKEN=',
      'BOOTSTRAP_OWNER_EMAIL=',
      'VAULT_MASTER_KEY=',
      'SESSION_SECRET=',
      'DASHBOARD_ADMIN_PASSWORD=',
      'PUBLIC_BASE_URL=',
      'SIGNUP_MODE=',
      'RESEND_API_KEY=',
      'INVITE_EMAIL_FROM=',
    ]) {
      expect(content).toContain(key)
    }
  })

  it('console status checks ALL D1 bindings for placeholders and warns/blocks on missing assets.directory', async () => {
    const dir = makeTempDir('aisaas-status-all-d1-')
    writeFileSync(
      join(dir, 'control.config.json'),
      JSON.stringify({
        schema_version: 1,
        name: 'acme-ctrl',
        adapter: 'cloudflare',
        domain: 'console.acme.io',
        sandbox_domain: null,
        workspace_mode: 'self-hosted',
        created_at: '2026-12-27T00:00:00.000Z',
      }),
      'utf8',
    )
    writeFileSync(
      join(dir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'acme-ctrl-sandbox',
        assets: { directory: './dist/client' },
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'acme-ctrl-sandbox',
            database_id: '11111111-2222-3333-4444-555555555555',
          },
          {
            binding: 'EXTRA_DB',
            database_name: 'acme-ctrl-extra',
            database_id: 'REPLACE_WITH_EXTRA_D1_ID',
          },
        ],
      }),
      'utf8',
    )
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'acme-ctrl',
        scripts: { build: 'node -e "console.log(1)"' },
      }),
      'utf8',
    )

    const statusRes = await runCli(['console', 'status', '--dir', dir, '--env', 'sandbox', '--json'])
    expect(statusRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(statusRes.stdout) as {
      data: {
        has_placeholder_d1: boolean
        assets_directory: string | null
        assets_missing: boolean
        ready: boolean
        blockers: string[]
        warnings: string[]
      }
      notices: string[]
    }
    expect(parsed.data.has_placeholder_d1).toBe(true)
    expect(parsed.data.ready).toBe(false)
    expect(parsed.data.blockers.some((b) => b.includes('EXTRA_DB'))).toBe(true)
    expect(parsed.data.assets_directory).toBe('./dist/client')
    expect(parsed.data.assets_missing).toBe(true)
    expect(parsed.data.warnings.some((w) => w.includes('./dist/client'))).toBe(true)
    expect(parsed.notices.some((n) => n.includes('./dist/client'))).toBe(true)
  })

  it('console deploy auto-builds frontend assets before wrangler deploy and emits token notice for --register-context', async () => {
    const workDir = makeTempDir('aisaas-deploy-autobuild-')
    const ctrlDir = join(workDir, 'ctrl')
    mkdirSync(ctrlDir, { recursive: true })
    writeFileSync(
      join(ctrlDir, 'control.config.json'),
      JSON.stringify({
        schema_version: 1,
        name: 'acme-ctrl',
        adapter: 'cloudflare',
        domain: 'console.acme.io',
        sandbox_domain: 'console-sbx.acme.io',
        workspace_mode: 'self-hosted',
        created_at: '2026-12-27T00:00:00.000Z',
      }),
      'utf8',
    )
    writeFileSync(
      join(ctrlDir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'acme-ctrl-sandbox',
        assets: { directory: './dist/client' },
        routes: [{ pattern: 'console-sbx.acme.io', custom_domain: true }],
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'acme-ctrl-sandbox',
            database_id: '11111111-2222-3333-4444-555555555555',
          },
        ],
      }),
      'utf8',
    )
    writeFileSync(
      join(ctrlDir, 'package.json'),
      JSON.stringify({
        name: 'acme-ctrl',
        scripts: {
          'build:client':
            'node -e "const fs=require(\'fs\');fs.mkdirSync(\'dist/client\',{recursive:true});fs.writeFileSync(\'dist/client/index.html\',\'ok\')"',
        },
      }),
      'utf8',
    )

    // Dry-run includes build_command in plan
    const dryRes = await runCli([
      'console',
      'deploy',
      '--dir',
      ctrlDir,
      '--env',
      'sandbox',
      '--dry-run',
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryData = JSON.parse(dryRes.stdout).data as {
      build_command: string[] | null
      assets_built: boolean
    }
    expect(dryData.build_command).toEqual(['npm', 'run', 'build:client'])
    expect(dryData.assets_built).toBe(false)
    expect(existsSync(join(ctrlDir, 'dist', 'client', 'index.html'))).toBe(false)

    // Mock wrangler checks that dist/client already exists when deploy runs
    const mockWrangler = join(workDir, 'mock-wrangler.sh')
    writeFileSync(
      mockWrangler,
      `#!/bin/sh
if [ "$1" = "deploy" ]; then
  if [ ! -f "${join(ctrlDir, 'dist', 'client', 'index.html')}" ]; then
    echo "dist/client missing" >&2
    exit 1
  fi
fi
echo "Deployed https://console-sbx.acme.io"
exit 0
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)
    process.env.AISAAS_WRANGLER_BIN = mockWrangler

    const deployRes = await runCli([
      'console',
      'deploy',
      '--dir',
      ctrlDir,
      '--env',
      'sandbox',
      '--register-context',
      'selfhosted-sbx',
      '--json',
    ])
    expect(deployRes.exitCode).toBe(EXIT_CODES.OK)
    const deployEnv = JSON.parse(deployRes.stdout) as {
      data: {
        deployed: boolean
        assets_built: boolean
        registered_context: { name: string; has_token: boolean }
      }
      notices: string[]
    }
    expect(deployEnv.data.deployed).toBe(true)
    expect(deployEnv.data.assets_built).toBe(true)
    expect(existsSync(join(ctrlDir, 'dist', 'client', 'index.html'))).toBe(true)
    expect(deployEnv.data.registered_context.has_token).toBe(false)
    expect(deployEnv.notices.some((n) => n.includes('aisaaskit login'))).toBe(true)
    expect(deployEnv.notices.some((n) => n.includes('aisaaskit console profile add selfhosted-sbx'))).toBe(true)
  })
})

describe('2. P0-13: console ai & console policy use resolveConsoleConnection (config.json > legacy, --context/--workspace)', () => {
  let serverA: Server
  let serverB: Server
  let urlA: string
  let urlB: string
  const requestsA: Array<{ path: string; auth?: string; workspace?: string }> = []
  const requestsB: Array<{ path: string; auth?: string; workspace?: string }> = []

  beforeAll(async () => {
    const makeHandler =
      (log: typeof requestsA, policySource: string) =>
      (req: IncomingMessage, res: ServerResponse) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        log.push({
          path: u.pathname,
          auth: req.headers.authorization,
          workspace: req.headers['x-workspace-id'] as string | undefined,
        })
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        if (u.pathname === '/v1/control/sdk-policy') {
          res.setHeader('X-Policy-Source', policySource)
          res.end(JSON.stringify({ ok: true, policy: DEFAULT_SDK_VERSION_POLICY }))
          return
        }
        if (u.pathname === '/v1/control/ai/gateways') {
          res.end(JSON.stringify({ gateways: [{ id: 'gw-test', provider: 'openai-compatible' }] }))
          return
        }
        if (u.pathname === '/v1/control/evaluations') {
          const mkEval = (id: string) => ({
            evaluation_id: id,
            project_id: 'demo',
            env: 'production',
            suite: 'smoke',
            verdict: 'passed',
            status: 'completed',
            totals: { total: 1, passed: 1, failed: 0, skipped: 0, pass_rate: 1 },
            canary: { total: 0, killed: 0, survived: 0, kill_rate: 1, valid: true, cases: [], results: [] },
            cost_and_latency: {
              total_cost_usd: 0.01,
              avg_cost_usd: 0.01,
              p50_latency_ms: 100,
              p95_latency_ms: 100,
              total_tokens_in: 10,
              total_tokens_out: 10,
            },
            cases: [{ id: 'c1', passed: true }],
            created_at: '2026-12-27T00:00:00.000Z',
          })
          res.end(JSON.stringify({ evaluations: [mkEval('eval_1'), mkEval('eval_2')] }))
          return
        }
        res.end(JSON.stringify({ ok: true }))
      }

    serverA = createServer(makeHandler(requestsA, 'd1'))
    serverB = createServer(makeHandler(requestsB, 'env_override'))
    await Promise.all([
      new Promise<void>((r) => serverA.listen(0, '127.0.0.1', () => r())),
      new Promise<void>((r) => serverB.listen(0, '127.0.0.1', () => r())),
    ])
    urlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`
    urlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((r) => serverA.close(() => r())),
      new Promise<void>((r) => serverB.close(() => r())),
    ])
  })

  beforeEach(() => {
    requestsA.length = 0
    requestsB.length = 0
  })

  it('prefers config.json over legacy auth.json/prod.env and honors --context and --workspace across console ai & policy', async () => {
    const cfgDir = join(process.env.AISAAS_HOME_DIR!, '.config', 'aisaas')
    mkdirSync(cfgDir, { recursive: true })
    // Seed legacy files pointing to a bogus URL that should NOT be chosen over config.json
    writeFileSync(
      join(cfgDir, 'auth.json'),
      JSON.stringify({
        production: { dashboard_url: 'https://legacy-auth.invalid', token: 'tok_legacy_auth' },
      }),
      'utf8',
    )
    writeFileSync(
      join(cfgDir, 'prod.env'),
      'AISAAS_CONSOLE_URL=https://legacy-prod.invalid\nAISAAS_CONSOLE_TOKEN=tok_legacy_prod\n',
      'utf8',
    )

    upsertContextProfile({
      name: 'ctx-a',
      dashboard_url: urlA,
      workspace: 'ws_alpha',
      default_env: 'production',
      token: 'tok_ctx_a',
      setActive: true,
    })
    upsertContextProfile({
      name: 'ctx-b',
      dashboard_url: urlB,
      workspace: 'ws_beta',
      default_env: 'production',
      token: 'tok_ctx_b',
    })

    // 1. Active profile (ctx-a) wins over legacy auth.json / prod.env
    const gwA = await runCli(['console', 'ai', 'gateways', 'list', '--env', 'production', '--json'])
    expect(gwA.exitCode).toBe(EXIT_CODES.OK)
    expect(requestsA[0]).toEqual({
      path: '/v1/control/ai/gateways',
      auth: 'Bearer tok_ctx_a',
      workspace: 'ws_alpha',
    })

    // 2. Explicit --context ctx-b + --workspace ws_override overrides active context on console ai
    const gwB = await runCli([
      'console',
      'ai',
      'gateways',
      'list',
      '--env',
      'production',
      '--context',
      'ctx-b',
      '--workspace',
      'ws_override',
      '--json',
    ])
    expect(gwB.exitCode).toBe(EXIT_CODES.OK)
    expect(requestsB[0]).toEqual({
      path: '/v1/control/ai/gateways',
      auth: 'Bearer tok_ctx_b',
      workspace: 'ws_override',
    })

    // 3. console ai eval compare respects --context ctx-b and sends ws_beta
    const evalB = await runCli([
      'console',
      'ai',
      'eval',
      'compare',
      '--baseline',
      'eval_1',
      '--candidate',
      'eval_2',
      '--project',
      'demo',
      '--env',
      'production',
      '--context',
      'ctx-b',
      '--json',
    ])
    expect(evalB.exitCode).toBe(EXIT_CODES.OK)
    expect(
      requestsB.some(
        (r) =>
          r.path === '/v1/control/evaluations' &&
          r.auth === 'Bearer tok_ctx_b' &&
          r.workspace === 'ws_beta',
      ),
    ).toBe(true)

    // 4. console policy show prefers config.json, honors --context ctx-b, --workspace, AND reads X-Policy-Source header
    const polA = await runCli(['console', 'policy', 'show', '--json'])
    expect(polA.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(polA.stdout).data.source).toBe('d1')
    expect(requestsA.some((r) => r.path === '/v1/control/sdk-policy' && r.workspace === 'ws_alpha')).toBe(true)

    const polB = await runCli([
      'console',
      'policy',
      'show',
      '--context',
      'ctx-b',
      '--workspace',
      'ws_pol_custom',
      '--json',
    ])
    expect(polB.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(polB.stdout).data.source).toBe('env_override')
    expect(
      requestsB.some(
        (r) =>
          r.path === '/v1/control/sdk-policy' &&
          r.auth === 'Bearer tok_ctx_b' &&
          r.workspace === 'ws_pol_custom',
      ),
    ).toBe(true)
  })
})

describe('3. P1: 3 live CLI contract drift fixes (billing payload, auto_renewable vault, X-Policy-Source)', () => {
  it('normalizeWorkspaceBillingPayload maps total_used/active_members, seat_limit/max_seats, month_events_used/limit, and root.plan_quota', () => {
    const summary1 = normalizeWorkspaceBillingPayload(
      {
        workspace_id: 'ws_live',
        plan: { id: 'pro_indie', status: 'active' },
        usage: {
          apps_used: 4,
          month_events_used: 88200,
        },
        seats: {
          total_used: 3,
          active_members: 2,
          seat_limit: 5,
        },
        plan_quota: {
          max_apps: 10,
          max_seats: 5,
          month_events_limit: 250000,
          patrol_credits_monthly: 200,
        },
        patrol_credits: { balance: 180 },
      },
      { consoleUrl: 'https://console.example.test', env: 'production' },
    )

    expect(summary1.quotas.apps).toEqual({ used: 4, limit: 10 })
    expect(summary1.quotas.seats).toEqual({ used: 3, limit: 5 })
    expect(summary1.quotas.monthly_events).toEqual({ used: 88200, limit: 250000 })
    expect(summary1.patrol_credits).toMatchObject({ balance: 180, monthly_included: 200 })

    // Fallback: active_members when total_used absent, max_seats from plan_quota, no false used from plan_quota.seats
    const summary2 = normalizeWorkspaceBillingPayload(
      {
        workspace_id: 'ws_fallback',
        seats: { active_members: 2 },
        plan_quota: { apps: 15, seats: 8, monthly_events: 500000 },
      },
      { consoleUrl: 'https://console.example.test', env: 'production' },
    )
    expect(summary2.quotas.apps).toEqual({ used: null, limit: 15 })
    expect(summary2.quotas.seats).toEqual({ used: 2, limit: 8 })
    expect(summary2.quotas.monthly_events).toEqual({ used: null, limit: 500000 })
  })

  it('extractExpiringSoonCredentials skips auto_renewable OAuth credentials (google_oauth/gmail_oauth) without false alarms', () => {
    const nowMs = Date.parse('2026-12-27T12:00:00.000Z')
    const out = extractExpiringSoonCredentials(
      [
        {
          cred_key: 'google_oauth',
          expires_at: '2026-12-27T12:30:00.000Z',
          auto_renewable: true,
          expiring_soon: false,
          status: 'healthy',
        },
        {
          cred_key: 'gmail_oauth',
          expires_at: '2026-12-27T11:00:00.000Z',
          auto_renewable: true,
          status: 'healthy',
        },
        {
          cred_key: 'static_api_key',
          expires_at: '2027-01-02T00:00:00.000Z',
          auto_renewable: false,
          status: 'healthy',
        },
      ],
      { nowMs },
    )

    expect(out.map((c) => c.cred_key)).toEqual(['static_api_key'])
  })
})

describe('4. P1: console cred exec PEM redaction & blocked env hardening', () => {
  it('redacts short PEM tail lines (>=4 chars) and header-stripped newline-removed base64 bodies', () => {
    const pem = [
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB',
      'AQDummyLineTwoBase64PayloadForTestingOnly1234567',
      'Ab9=',
      '-----END PRIVATE KEY-----',
    ].join('\n')

    const secrets = collectVaultSecretRedactions({
      env_vars: { SIGNING_PRIVATE_KEY: pem },
    })

    const strippedBypass =
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDummyLineTwoBase64PayloadForTestingOnly1234567Ab9='
    const leaked = `compact=${strippedBypass}\ntail=Ab9=\nnormal=ok`
    const redacted = redactCredExecOutput(leaked, secrets)

    expect(redacted).not.toContain(strippedBypass)
    expect(redacted).not.toContain('Ab9=')
    expect(redacted).toContain('compact=***REDACTED***')
    expect(redacted).toContain('tail=***REDACTED***')
    expect(redacted).toContain('normal=ok')
  })

  it('blocks dangerous loader/shell/python env vars in BLOCKED_CRED_EXEC_ENV_KEYS and strips them in cred exec', async () => {
    for (const key of [
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'DYLD_LIBRARY_PATH',
      'NODE_OPTIONS',
      'BASH_ENV',
      'ENV',
      'SHELLOPTS',
      'PS4',
      'PYTHONPATH',
      'PROMPT_COMMAND',
    ]) {
      expect(BLOCKED_CRED_EXEC_ENV_KEYS.has(key)).toBe(true)
    }

    process.env.AISAAS_CONSOLE_URL = 'https://console.example.test'
    process.env.AISAAS_CONSOLE_TOKEN = 'tok_cred_exec_test_999'
    process.env.LD_LIBRARY_PATH = '/tmp/evil-ld'
    process.env.DYLD_LIBRARY_PATH = '/tmp/evil-dyld'
    process.env.SHELLOPTS = 'xtrace'
    process.env.PS4 = '+evil+'
    process.env.PYTHONPATH = '/tmp/evil-py'
    process.env.PROMPT_COMMAND = 'echo evil'

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          env_vars: { DEMO_SECRET: 'demo_secret_val_12345' },
          credentials: {
            demo_secret: {
              payload: { value: 'demo_secret_val_12345' },
              env_vars: { DEMO_SECRET: 'demo_secret_val_12345' },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const res = await runCli([
      'console',
      'cred',
      'exec',
      '--keys',
      'demo_secret',
      '--yes',
      '--json',
      '--',
      process.execPath,
      '-e',
      'console.log(JSON.stringify({ld:process.env.LD_LIBRARY_PATH,dyld:process.env.DYLD_LIBRARY_PATH,sh:process.env.SHELLOPTS,ps4:process.env.PS4,py:process.env.PYTHONPATH,pc:process.env.PROMPT_COMMAND,hasSecret:Boolean(process.env.DEMO_SECRET)}))',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const stdout = JSON.parse(res.stdout).data.stdout.trim()
    expect(JSON.parse(stdout)).toEqual({ hasSecret: true })

    // Verify official example places --json BEFORE --
    const schemaRes = await runCli(['schema', 'console cred exec', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaData = JSON.parse(schemaRes.stdout).data as {
      examples?: string[]
      command?: { examples?: string[] }
    }
    const examples = schemaData.examples ?? schemaData.command?.examples ?? []
    expect(examples[0]).toContain('--json -- curl')
  })
})

describe('5. P1/P2: Profile/Workspace state pollution guards & BOOLEAN_FLAGS', () => {
  it('does not pollute active profile workspace when --url targets a different origin, and passes conn.env when creating default profile', async () => {
    upsertContextProfile({
      name: 'prod',
      dashboard_url: 'https://prod.example.test',
      workspace: 'ws_prod',
      default_env: 'production',
      token: 'tok_prod_123',
      setActive: true,
    })

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url === 'https://other.example.test/v1/workspaces' && (init?.method ?? 'GET') === 'GET') {
        return new Response(
          JSON.stringify({
            workspaces: [{ workspace_id: 'ws_other', slug: 'other', name: 'Other Org' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === 'https://other.example.test/v1/workspaces' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            workspace: { workspace_id: 'ws_created_other', slug: 'new-other', name: 'New Other' },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === 'https://fresh-sbx.example.test/v1/workspaces') {
        return new Response(
          JSON.stringify({
            workspaces: [{ workspace_id: 'ws_sbx', slug: 'sbx', name: 'Sandbox WS' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    // Cross-origin workspace use leaves prod.workspace untouched
    const useOther = await runCli([
      'console',
      'workspace',
      'use',
      'ws_other',
      '--url',
      'https://other.example.test',
      '--token',
      'tok_other',
      '--json',
    ])
    expect(useOther.exitCode).toBe(EXIT_CODES.OK)
    const useOtherParsed = JSON.parse(useOther.stdout) as {
      data: { profile_updated: boolean; active_workspace: string }
      notices: string[]
    }
    expect(useOtherParsed.data.profile_updated).toBe(false)
    expect(useOtherParsed.notices.length).toBeGreaterThan(0)
    expect(loadGlobalConfig().contexts.prod?.workspace).toBe('ws_prod')

    // Cross-origin workspace create --use also leaves prod.workspace untouched
    const createOther = await runCli([
      'console',
      'workspace',
      'create',
      'New Other',
      '--slug',
      'new-other',
      '--use',
      '--url',
      'https://other.example.test',
      '--token',
      'tok_other',
      '--json',
    ])
    expect(createOther.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(createOther.stdout).data.activated).toBe(false)
    expect(loadGlobalConfig().contexts.prod?.workspace).toBe('ws_prod')

    // Fresh home with no profiles: workspace use --env sandbox persists default_env: 'sandbox'
    const freshHome = makeTempDir('aisaas-fresh-sbx-')
    process.env.HOME = freshHome
    process.env.AISAAS_HOME_DIR = freshHome
    const sbxUse = await runCli([
      'console',
      'workspace',
      'use',
      'ws_sbx',
      '--env',
      'sandbox',
      '--url',
      'https://fresh-sbx.example.test',
      '--token',
      'tok_sbx',
      '--json',
    ])
    expect(sbxUse.exitCode).toBe(EXIT_CODES.OK)
    expect(loadGlobalConfig(freshHome).contexts.default?.default_env).toBe('sandbox')
  })

  it('tracks AISAAS_BOOTSTRAPPED_WORKSPACE so --context switch is not shadowed by stale bootstrapped workspace', () => {
    const savedProd = upsertContextProfile({
      name: 'prod',
      dashboard_url: 'https://prod.example.test',
      workspace: 'ws_prod',
      default_env: 'production',
      setActive: true,
    })
    upsertContextProfile({
      name: 'staging-no-ws',
      dashboard_url: 'https://staging.example.test',
      default_env: 'sandbox',
    })

    const simEnv: NodeJS.ProcessEnv = { AISAAS_HOME_DIR: process.env.AISAAS_HOME_DIR }
    applyContextProfileToEnv(savedProd.profile, simEnv)
    expect(simEnv.AISAAS_WORKSPACE).toBe('ws_prod')
    expect(simEnv.AISAAS_BOOTSTRAPPED_WORKSPACE).toBe('ws_prod')

    // Switching --context to a profile without workspace must NOT inherit bootstrapped ws_prod
    expect(resolveActiveWorkspaceId(undefined, { env: simEnv, contextName: 'staging-no-ws' })).toBeUndefined()

    // Explicit non-bootstrapped caller AISAAS_WORKSPACE is still respected
    simEnv.AISAAS_WORKSPACE = 'ws_explicit_caller'
    expect(resolveActiveWorkspaceId(undefined, { env: simEnv, contextName: 'staging-no-ws' })).toBe(
      'ws_explicit_caller',
    )
  })

  it('console profile add preserves existing default_env & adapter when omitted, and profile show respects --context & AISAAS_CONTEXT', async () => {
    const add1 = await runCli([
      'console',
      'profile',
      'add',
      'staging',
      '--url',
      'https://staging.example.test',
      '--env',
      'sandbox',
      '--adapter',
      'docker',
      '--workspace',
      'ws_stage',
      '--json',
    ])
    expect(add1.exitCode).toBe(EXIT_CODES.OK)

    // Update URL/token only -> keeps default_env=sandbox & adapter=docker
    const add2 = await runCli([
      'console',
      'profile',
      'add',
      'staging',
      '--url',
      'https://staging-v2.example.test',
      '--token',
      'tok_rotated_123456',
      '--json',
    ])
    expect(add2.exitCode).toBe(EXIT_CODES.OK)
    const updatedCtx = JSON.parse(add2.stdout).data.context
    expect(updatedCtx.dashboard_url).toBe('https://staging-v2.example.test')
    expect(updatedCtx.default_env).toBe('sandbox')
    expect(updatedCtx.adapter).toBe('docker')
    expect(updatedCtx.workspace).toBe('ws_stage')

    // Add another active profile
    await runCli([
      'console',
      'profile',
      'add',
      'prod',
      '--url',
      'https://prod.example.test',
      '--use',
      '--json',
    ])

    // profile show --context staging
    const showFlag = await runCli(['console', 'profile', 'show', '--context', 'staging', '--json'])
    expect(showFlag.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(showFlag.stdout).data.context.name).toBe('staging')

    // profile show with AISAAS_CONTEXT=staging
    process.env.AISAAS_CONTEXT = 'staging'
    const showEnv = await runCli(['console', 'profile', 'show', '--json'])
    expect(showEnv.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(showEnv.stdout).data.context.name).toBe('staging')
  })

  it('argv BOOLEAN_FLAGS includes enabled, notify, and force-notify without breaking space-separated boolean literals', () => {
    const p1 = parseArgv(['console', 'collector', 'set', '--enabled', 'my-project', '--type', 'gsc'])
    expect(p1.flags.enabled).toBe(true)
    expect(p1.positionals).toEqual(['console', 'collector', 'set', 'my-project'])

    const p2 = parseArgv(['console', 'cred', 'check', '--notify', '--force-notify', 'extra-pos'])
    expect(p2.flags.notify).toBe(true)
    expect(p2.flags['force-notify']).toBe(true)
    expect(p2.positionals).toEqual(['console', 'cred', 'check', 'extra-pos'])

    // Legacy space-separated boolean literal still works
    const p3 = parseArgv(['discover', 'wiki', 'sync', '--notify', 'false'])
    normalizeFlags(p3.flags)
    expect(p3.flags.notify).toBe(false)
    expect(p3.positionals).toEqual(['discover', 'wiki', 'sync'])

    // Invalid value and conflict rejected
    expect(() => normalizeFlags(parseArgv(['--enabled=maybe']).flags)).toThrow(/--enabled/)
    expect(() => normalizeFlags(parseArgv(['--force-notify', '--force-notify=false']).flags)).toThrow(
      /--force-notify/,
    )
  })
})
