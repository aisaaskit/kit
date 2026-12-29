import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { clearVaultCredentialCache } from '../core/credential-vault.js'
import { createCliRuntime, runCli } from '../index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const originalFetch = globalThis.fetch
const originalEnv: Record<string, string | undefined> = {}

function setTempEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in originalEnv)) originalEnv[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch
  clearVaultCredentialCache()
  for (const [k, v] of Object.entries(originalEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete originalEnv[k]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function initSampleApp(name = 'Barcode Label Kit'): Promise<string> {
  const root = makeTempDir('aisaas-tk130ff-')
  const appDir = join(root, 'barcode-label-kit')
  const res = await runCli([
    'project',
    'init',
    name,
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

function makeVaultResponse(creds: Record<string, { value: string; envVar: string }>) {
  const credentials: Record<string, unknown> = {}
  const env_vars: Record<string, string> = {}
  for (const [credKey, spec] of Object.entries(creds)) {
    credentials[credKey] = {
      cred_key: credKey,
      source: 'database',
      status: 'healthy',
      payload: { value: spec.value },
      env_vars: { [spec.envVar]: spec.value },
    }
    env_vars[spec.envVar] = spec.value
  }
  return new Response(
    JSON.stringify({
      ok: true,
      source: 'credential_vault',
      count: Object.keys(creds).length,
      credentials,
      env_vars,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

describe('TK-130ff17b8be9: env secrets sync --provider paddle & env provision --with-paddle-sandbox', () => {
  it('exposes env.secrets.sync and env.provision --with-paddle-sandbox in progressive schema', async () => {
    const { registry } = await createCliRuntime()
    const syncSchema = registry.getSchemaForQuery('project env secrets-sync', { compact: true }) as {
      level: string
      command: {
        id: string
        path: string[]
        supports: { dryRun: boolean }
        confirmation: string
        inputSchema: { properties: Record<string, unknown>; required: string[] }
      }
    }
    expect(syncSchema.level).toBe('command')
    expect(syncSchema.command.id).toBe('project.env.secrets-sync')
    expect(syncSchema.command.path).toEqual(['project', 'env', 'secrets-sync'])
    expect(syncSchema.command.supports.dryRun).toBe(true)
    expect(syncSchema.command.confirmation).toBe('production')
    expect(syncSchema.command.inputSchema.required).toEqual(['env', 'provider'])
    expect(syncSchema.command.inputSchema.properties).toHaveProperty('provision-catalog')

    const provisionSchema = registry.getSchemaForQuery('project env provision', { compact: true }) as {
      command: { inputSchema: { properties: Record<string, unknown> } }
    }
    expect(provisionSchema.command.inputSchema.properties).toHaveProperty('with-paddle-sandbox')
    expect(provisionSchema.command.inputSchema.properties).toHaveProperty('provision-catalog')
  })

  it('dry-run previews planned Paddle Sandbox secrets & server/commerce.ts plans without touching disk or network', async () => {
    const appDir = await initSampleApp()
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const res = await runCli(['project', 'env', 'secrets-sync',
      '--env',
      'sandbox',
      '--provider',
      'paddle',
      '--provision-catalog',
      '--dry-run',
      '--dir',
      appDir,
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(fetchSpy).not.toHaveBeenCalled()

    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      data: {
        dry_run: boolean
        provider: string
        env: string
        vault_env: string
        values_masked: boolean
        zero_temp_files: boolean
        vault_keys: string[]
        synced_keys: string[]
        provision_catalog: boolean
        planned_catalog_plans: Array<{ id: string; amount_cents: number; price_env_keys: string[] }>
        cloudflare_plan: { command: string[]; stdin_format: string }
      }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.data.dry_run).toBe(true)
    expect(parsed.data.provider).toBe('paddle')
    expect(parsed.data.env).toBe('sandbox')
    expect(parsed.data.vault_env).toBe('production')
    expect(parsed.data.values_masked).toBe(true)
    expect(parsed.data.zero_temp_files).toBe(true)
    expect(parsed.data.vault_keys).toEqual([
      'paddle_sandbox_api_key',
      'paddle_sandbox_client_token',
      'paddle_sandbox_webhook_secret',
    ])
    expect(parsed.data.synced_keys).toEqual([
      'PADDLE_API_KEY',
      'PADDLE_CLIENT_TOKEN',
      'PADDLE_LIFETIME_PRICE_ID',
      'PADDLE_MONTHLY_PRICE_ID',
      'PADDLE_PRICE_ID',
      'PADDLE_WEBHOOK_SECRET',
    ])
    expect(parsed.data.planned_catalog_plans.length).toBeGreaterThanOrEqual(2)
    expect(parsed.data.cloudflare_plan.command).toEqual([
      'wrangler',
      'secret',
      'bulk',
      '--config',
      'wrangler.jsonc',
      '--env',
      'sandbox',
    ])
    expect(parsed.data.cloudflare_plan.stdin_format).toBe('json')
  })

  it('pipes Vault Paddle Sandbox secrets directly to wrangler secret bulk via stdin (zero temp files) with OAuth fallback', async () => {
    const appDir = await initSampleApp()
    const binDir = makeTempDir('aisaas-tk130ff-wrangler-')
    const fakeHome = makeTempDir('aisaas-tk130ff-home-')
    mkdirSync(join(fakeHome, '.wrangler', 'config'), { recursive: true })
    writeFileSync(join(fakeHome, '.wrangler', 'config', 'default.toml'), 'oauth_token = "ok"\n', 'utf8')

    const argvLog = join(binDir, 'argv.log')
    const stdinLog = join(binDir, 'stdin.log')
    const mockWrangler = join(binDir, 'wrangler-bulk.sh')
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
if [ -n "$CLOUDFLARE_API_TOKEN" ]; then
  echo "✘ [ERROR] Authentication error [code: 10000]" >&2
  exit 1
fi
printf '%s\\n' "$@" > "${argvLog}"
cat > "${stdinLog}"
echo "✨ Success! Uploaded 3 secrets."
exit 0
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)

    const apiKey = 'pdl_sdbx_apikey_01testsecretkey999'
    const clientToken = 'test_01sandboxclienttoken888'
    const webhookSecret = 'pdl_ntfset_01sandboxwhsec777'

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      expect(url).toContain('/v1/control/credentials/resolve')
      expect(init?.method).toBe('POST')
      return makeVaultResponse({
        paddle_sandbox_api_key: { value: apiKey, envVar: 'PADDLE_SANDBOX_API_KEY' },
        paddle_sandbox_client_token: { value: clientToken, envVar: 'PADDLE_SANDBOX_CLIENT_TOKEN' },
        paddle_sandbox_webhook_secret: { value: webhookSecret, envVar: 'PADDLE_SANDBOX_WEBHOOK_SECRET' },
      })
    }) as unknown as typeof fetch

    setTempEnv({
      AISAAS_WRANGLER_BIN: mockWrangler,
      AISAAS_CONSOLE_URL: 'https://console.aisaaskit.app',
      AISAAS_CONTROL_TOKEN: 'tok-vault-test',
      CLOUDFLARE_API_TOKEN: 'stale-scoped-token',
      HOME: fakeHome,
    })

    const res = await runCli(['project', 'env', 'secrets-sync',
      '--env',
      'sandbox',
      '--provider',
      'paddle',
      '--dir',
      appDir,
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    // Zero plaintext secret leakage in stdout/stderr
    for (const secret of [apiKey, clientToken, webhookSecret]) {
      expect(res.stdout).not.toContain(secret)
      expect(res.stderr).not.toContain(secret)
    }

    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      data: {
        synced_keys: string[]
        secret_count: number
        values_masked: boolean
        zero_temp_files: boolean
        auth_fallback_used: boolean
      }
      notices: string[]
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.data.synced_keys).toEqual([
      'PADDLE_API_KEY',
      'PADDLE_CLIENT_TOKEN',
      'PADDLE_WEBHOOK_SECRET',
    ])
    expect(parsed.data.secret_count).toBe(3)
    expect(parsed.data.values_masked).toBe(true)
    expect(parsed.data.zero_temp_files).toBe(true)
    expect(parsed.data.auth_fallback_used).toBe(true)

    const capturedArgv = readFileSync(argvLog, 'utf8').trim().split('\n')
    expect(capturedArgv).toEqual(['secret', 'bulk', '--config', 'wrangler.jsonc', '--env', 'sandbox'])
    const capturedJson = JSON.parse(readFileSync(stdinLog, 'utf8')) as Record<string, string>
    expect(capturedJson).toEqual({
      PADDLE_API_KEY: apiKey,
      PADDLE_CLIENT_TOKEN: clientToken,
      PADDLE_WEBHOOK_SECRET: webhookSecret,
    })
  })

  it('provisions/reuses Paddle Sandbox product & prices from server/commerce.ts when --provision-catalog is passed', async () => {
    const appDir = await initSampleApp('Ad Mockup Kit')
    const binDir = makeTempDir('aisaas-tk130ff-catalog-')
    const stdinLog = join(binDir, 'stdin.log')
    const mockWrangler = join(binDir, 'wrangler-bulk.sh')
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
cat > "${stdinLog}"
echo "✨ Success! Uploaded 6 secrets."
exit 0
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)

    const apiKey = 'pdl_sdbx_apikey_01catalogkey'
    const clientToken = 'test_01catalogtoken'
    const webhookSecret = 'pdl_ntfset_01catalogwhsec'

    let createdPrices = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.includes('/v1/control/credentials/resolve')) {
        return makeVaultResponse({
          paddle_sandbox_api_key: { value: apiKey, envVar: 'PADDLE_SANDBOX_API_KEY' },
          paddle_sandbox_client_token: { value: clientToken, envVar: 'PADDLE_SANDBOX_CLIENT_TOKEN' },
          paddle_sandbox_webhook_secret: { value: webhookSecret, envVar: 'PADDLE_SANDBOX_WEBHOOK_SECRET' },
        })
      }
      if (url.startsWith('https://sandbox-api.paddle.com/products') && method === 'GET') {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'https://sandbox-api.paddle.com/products' && method === 'POST') {
        return new Response(
          JSON.stringify({ data: { id: 'pro_01sbx_admockupkit', name: 'Ad Mockup Kit' } }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.startsWith('https://sandbox-api.paddle.com/prices') && method === 'GET') {
        // Pretend pro_monthly already exists, lifetime needs creation
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'pri_01sbx_monthly_existing',
                product_id: 'pro_01sbx_admockupkit',
                unit_price: { amount: '1900', currency_code: 'USD' },
                billing_cycle: { interval: 'month', frequency: 1 },
                custom_data: { aisaas_plan_id: 'pro_monthly' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === 'https://sandbox-api.paddle.com/prices' && method === 'POST') {
        createdPrices += 1
        return new Response(
          JSON.stringify({
            data: {
              id: 'pri_01sbx_lifetime_created',
              product_id: 'pro_01sbx_admockupkit',
              unit_price: { amount: '4900', currency_code: 'USD' },
              billing_cycle: null,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    }) as unknown as typeof fetch

    setTempEnv({
      AISAAS_WRANGLER_BIN: mockWrangler,
      AISAAS_CONSOLE_URL: 'https://console.aisaaskit.app',
      AISAAS_CONTROL_TOKEN: 'tok-vault-test',
      CLOUDFLARE_API_TOKEN: undefined,
    })

    const res = await runCli(['project', 'env', 'secrets-sync',
      '--env',
      'sandbox',
      '--provider',
      'paddle',
      '--provision-catalog',
      '--dir',
      appDir,
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    expect(createdPrices).toBe(1)

    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      data: {
        synced_keys: string[]
        secret_count: number
        catalog: {
          product_id: string
          product_action: string
          prices: Array<{ plan_id: string; price_id: string; action: string }>
        }
      }
    }
    expect(parsed.data.secret_count).toBe(6)
    expect(parsed.data.synced_keys).toEqual([
      'PADDLE_API_KEY',
      'PADDLE_CLIENT_TOKEN',
      'PADDLE_LIFETIME_PRICE_ID',
      'PADDLE_MONTHLY_PRICE_ID',
      'PADDLE_PRICE_ID',
      'PADDLE_WEBHOOK_SECRET',
    ])
    expect(parsed.data.catalog.product_id).toBe('pro_01sbx_admockupkit')
    expect(parsed.data.catalog.product_action).toBe('created')
    expect(parsed.data.catalog.prices).toEqual([
      expect.objectContaining({
        plan_id: 'pro_monthly',
        price_id: 'pri_01sbx_monthly_existing',
        action: 'reused',
      }),
      expect.objectContaining({
        plan_id: 'lifetime',
        price_id: 'pri_01sbx_lifetime_created',
        action: 'created',
      }),
    ])

    const capturedJson = JSON.parse(readFileSync(stdinLog, 'utf8')) as Record<string, string>
    expect(capturedJson).toEqual({
      PADDLE_API_KEY: apiKey,
      PADDLE_CLIENT_TOKEN: clientToken,
      PADDLE_WEBHOOK_SECRET: webhookSecret,
      PADDLE_MONTHLY_PRICE_ID: 'pri_01sbx_monthly_existing',
      PADDLE_PRICE_ID: 'pri_01sbx_monthly_existing',
      PADDLE_LIFETIME_PRICE_ID: 'pri_01sbx_lifetime_created',
    })
  })

  it('blocks live keys on sandbox (PADDLE_ENV_PREFIX_MISMATCH) and requires --yes for production', async () => {
    const appDir = await initSampleApp()

    // 1. Production without --yes is blocked before any Vault/Wrangler call
    const prodBlocked = await runCli(['project', 'env', 'secrets-sync',
      '--env',
      'production',
      '--provider',
      'paddle',
      '--dir',
      appDir,
      '--json',
    ])
    expect(prodBlocked.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(prodBlocked.stdout).error.code).toBe('CONFIRMATION_REQUIRED')

    // 2. Sandbox with live key in Vault is rejected fast
    globalThis.fetch = vi.fn(async () =>
      makeVaultResponse({
        paddle_sandbox_api_key: { value: 'pdl_live_apikey_wrongenv', envVar: 'PADDLE_SANDBOX_API_KEY' },
        paddle_sandbox_client_token: { value: 'test_01ok', envVar: 'PADDLE_SANDBOX_CLIENT_TOKEN' },
      }),
    ) as unknown as typeof fetch

    setTempEnv({
      AISAAS_CONSOLE_URL: 'https://console.aisaaskit.app',
      AISAAS_CONTROL_TOKEN: 'tok-vault-test',
    })

    const mismatch = await runCli(['project', 'env', 'secrets-sync',
      '--env',
      'sandbox',
      '--provider',
      'paddle',
      '--dir',
      appDir,
      '--json',
    ])
    expect(mismatch.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(mismatch.stdout).error.code).toBe('PADDLE_ENV_PREFIX_MISMATCH')
    expect(mismatch.stdout).not.toContain('pdl_live_apikey_wrongenv')
  })

  it('skips missing optional webhook secret with notice, fails on missing required key, and redacts secrets on wrangler failure', async () => {
    const appDir = await initSampleApp()
    const binDir = makeTempDir('aisaas-tk130ff-err-')
    const apiKey = 'pdl_sdbx_apikey_01redactedtest'
    const clientToken = 'test_01redactedclient'

    // 1. Missing optional webhook secret still succeeds with notice
    const okWrangler = join(binDir, 'wrangler-ok.sh')
    writeFileSync(okWrangler, '#!/usr/bin/env bash\ncat > /dev/null\necho "ok"\nexit 0\n', 'utf8')
    chmodSync(okWrangler, 0o755)

    globalThis.fetch = vi.fn(async () =>
      makeVaultResponse({
        paddle_sandbox_api_key: { value: apiKey, envVar: 'PADDLE_SANDBOX_API_KEY' },
        paddle_sandbox_client_token: { value: clientToken, envVar: 'PADDLE_SANDBOX_CLIENT_TOKEN' },
      }),
    ) as unknown as typeof fetch

    setTempEnv({
      AISAAS_WRANGLER_BIN: okWrangler,
      AISAAS_CONSOLE_URL: 'https://console.aisaaskit.app',
      AISAAS_CONTROL_TOKEN: 'tok-vault-test',
      CLOUDFLARE_API_TOKEN: undefined,
    })

    const partialRes = await runCli(['project', 'env', 'secrets-sync',
      '--env',
      'sandbox',
      '--provider',
      'paddle',
      '--dir',
      appDir,
      '--json',
    ])
    expect(partialRes.exitCode).toBe(EXIT_CODES.OK)
    const partialParsed = JSON.parse(partialRes.stdout) as {
      data: { synced_keys: string[]; skipped_optional_keys: string[] }
      notices: string[]
    }
    expect(partialParsed.data.synced_keys).toEqual(['PADDLE_API_KEY', 'PADDLE_CLIENT_TOKEN'])
    expect(partialParsed.data.skipped_optional_keys).toEqual(['PADDLE_WEBHOOK_SECRET'])
    expect(partialParsed.notices.some((n) => n.includes('paddle_sandbox_webhook_secret'))).toBe(true)

    // 2. Wrangler bulk failure redacts echoed secret values
    const failWrangler = join(binDir, 'wrangler-fail.sh')
    writeFileSync(
      failWrangler,
      `#!/usr/bin/env bash
cat > /dev/null
echo "✘ [ERROR] Failed uploading ${apiKey} and ${clientToken}" >&2
exit 1
`,
      'utf8',
    )
    chmodSync(failWrangler, 0o755)
    process.env.AISAAS_WRANGLER_BIN = failWrangler

    const failRes = await runCli(['project', 'env', 'secrets-sync',
      '--env',
      'sandbox',
      '--provider',
      'paddle',
      '--dir',
      appDir,
      '--json',
    ])
    expect(failRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
    expect(JSON.parse(failRes.stdout).error.code).toBe('WRANGLER_SECRET_BULK_FAILED')
    expect(failRes.stdout).not.toContain(apiKey)
    expect(failRes.stdout).not.toContain(clientToken)
    expect(failRes.stdout).toContain('***REDACTED***')

    // 3. Missing required Vault credential returns VAULT_CREDENTIAL_MISSING
    globalThis.fetch = vi.fn(async () => makeVaultResponse({})) as unknown as typeof fetch
    const missingRes = await runCli(['project', 'env', 'secrets-sync',
      '--env',
      'sandbox',
      '--provider',
      'paddle',
      '--dir',
      appDir,
      '--json',
    ])
    expect(missingRes.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(missingRes.stdout).error.code).toBe('VAULT_CREDENTIAL_MISSING')
  })

  it('supports env provision --env sandbox --with-paddle-sandbox and rejects --env production --with-paddle-sandbox', async () => {
    const appDir = await initSampleApp('Trade Invoice Kit')

    // 1. Reject --with-paddle-sandbox on production
    const prodReject = await runCli(['project', 'env', 'provision',
      '--env',
      'production',
      '--with-paddle-sandbox',
      '--dry-run',
      '--dir',
      appDir,
      '--json',
    ])
    expect(prodReject.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(prodReject.stdout).error.code).toBe('PADDLE_SANDBOX_ENV_MISMATCH')

    // 2. Dry-run includes paddle_sandbox_sync preview and planned_actions entry
    const dryRes = await runCli(['project', 'env', 'provision',
      '--env',
      'sandbox',
      '--with-paddle-sandbox',
      '--dry-run',
      '--dir',
      appDir,
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryParsed = JSON.parse(dryRes.stdout) as {
      data: {
        planned_actions: string[]
        paddle_sandbox_sync: { synced_keys: string[]; zero_temp_files: boolean }
      }
    }
    expect(dryParsed.data.paddle_sandbox_sync.zero_temp_files).toBe(true)
    expect(dryParsed.data.paddle_sandbox_sync.synced_keys).toContain('PADDLE_API_KEY')
    expect(
      dryParsed.data.planned_actions.some((a) => a.includes('wrangler secret bulk')),
    ).toBe(true)

    // 3. Real execution provisions D1/R2 and pipes Paddle Sandbox secrets via stdin
    const binDir = makeTempDir('aisaas-tk130ff-prov-')
    const bulkStdinLog = join(binDir, 'bulk-stdin.log')
    const mockWrangler = join(binDir, 'wrangler-prov.sh')
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env bash
if [ "$1" = "d1" ] && [ "$2" = "list" ]; then
  echo '[]'
  exit 0
fi
if [ "$1" = "d1" ] && [ "$2" = "create" ]; then
  echo 'database_id = "11111111-2222-3333-4444-555555555555"'
  exit 0
fi
if [ "$1" = "r2" ] && [ "$2" = "bucket" ] && [ "$3" = "list" ]; then
  echo ''
  exit 0
fi
if [ "$1" = "r2" ] && [ "$2" = "bucket" ] && [ "$3" = "create" ]; then
  echo "Created bucket $4"
  exit 0
fi
if [ "$1" = "secret" ] && [ "$2" = "bulk" ]; then
  cat > "${bulkStdinLog}"
  echo "✨ Success! Uploaded 3 secrets."
  exit 0
fi
echo "unexpected args: $@" >&2
exit 1
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)

    globalThis.fetch = vi.fn(async () =>
      makeVaultResponse({
        paddle_sandbox_api_key: { value: 'pdl_sdbx_apikey_01prov', envVar: 'PADDLE_SANDBOX_API_KEY' },
        paddle_sandbox_client_token: { value: 'test_01prov', envVar: 'PADDLE_SANDBOX_CLIENT_TOKEN' },
        paddle_sandbox_webhook_secret: { value: 'pdl_ntfset_01prov', envVar: 'PADDLE_SANDBOX_WEBHOOK_SECRET' },
      }),
    ) as unknown as typeof fetch

    setTempEnv({
      AISAAS_WRANGLER_BIN: mockWrangler,
      AISAAS_CONSOLE_URL: 'https://console.aisaaskit.app',
      AISAAS_CONTROL_TOKEN: 'tok-vault-test',
      CLOUDFLARE_API_TOKEN: undefined,
    })

    const realRes = await runCli(['project', 'env', 'provision',
      '--env',
      'sandbox',
      '--with-paddle-sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(realRes.exitCode).toBe(EXIT_CODES.OK)
    const realParsed = JSON.parse(realRes.stdout) as {
      data: {
        patched_config: boolean
        paddle_sandbox_sync: { synced_keys: string[]; secret_count: number; zero_temp_files: boolean }
      }
    }
    expect(realParsed.data.patched_config).toBe(true)
    expect(realParsed.data.paddle_sandbox_sync.secret_count).toBe(3)
    expect(realParsed.data.paddle_sandbox_sync.zero_temp_files).toBe(true)
    expect(existsSync(bulkStdinLog)).toBe(true)
    expect(JSON.parse(readFileSync(bulkStdinLog, 'utf8'))).toEqual({
      PADDLE_API_KEY: 'pdl_sdbx_apikey_01prov',
      PADDLE_CLIENT_TOKEN: 'test_01prov',
      PADDLE_WEBHOOK_SECRET: 'pdl_ntfset_01prov',
    })
  })
})
