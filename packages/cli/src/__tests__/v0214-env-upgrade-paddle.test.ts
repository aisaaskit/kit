import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { createCliRuntime, runCli } from '../index.js'
import {
  inspectDeprecatedDashboardServiceBindings,
  patchDeprecatedDashboardServiceBinding,
} from '../services/project/env/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function initSampleApp(name = 'ReturnFlow'): Promise<string> {
  const root = makeTempDir('aisaas-v0214-')
  const appDir = join(root, name.toLowerCase().replace(/[^a-z0-9]+/g, '-'))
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

function makeMockWranglerSecretList(secretNames: string[]): string {
  const binDir = makeTempDir('aisaas-v0214-wrangler-')
  const scriptPath = join(binDir, 'mock-wrangler.sh')
  const payload = JSON.stringify(secretNames.map((name) => ({ name, type: 'secret_text' })))
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash
if [ "$1" = "secret" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '${payload}'
  exit 0
fi
echo "Unexpected wrangler invocation: $*" >&2
exit 1
`,
    'utf8',
  )
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

describe('v0.2.14 TK-b1cfe9a8b163 / TK-6121a07ddcd3 / TK-1f79574ca202', () => {
  describe('TK-b1cfe9a8b163: deprecated aisaas-dashboard-sandbox service binding detection & upgrade migration', () => {
    it('env.check detects deprecated aisaas-dashboard-sandbox in wrangler.jsonc and wrangler.toml with actionable fix', async () => {
      const appDir = await initSampleApp('Unified Plane Demo')
      const wranglerPath = join(appDir, 'wrangler.jsonc')
      const cleanRaw = readFileSync(wranglerPath, 'utf8')

      // 1. Clean template config has dashboard_binding_drift=false
      const cleanCheck = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(cleanCheck.exitCode).toBe(EXIT_CODES.OK)
      const cleanData = JSON.parse(cleanCheck.stdout).data as {
        dashboard_binding_drift: boolean
        findings: Array<{ code: string; severity: string; message: string }>
      }
      expect(cleanData.dashboard_binding_drift).toBe(false)
      expect(cleanData.findings.some((f) => f.code === 'DEPRECATED_DASHBOARD_SERVICE_BINDING')).toBe(false)

      // 2. Introduce deprecated aisaas-dashboard-sandbox in sandbox services binding (plus comment)
      const driftedRaw = cleanRaw.replace(
        '// "services": [{ "binding": "DASHBOARD", "service": "aisaas-dashboard" }],',
        '// legacy sandbox plane\n      "services": [\n        {\n          "binding": "DASHBOARD",\n          "service": "aisaas-dashboard-sandbox"\n        }\n      ],',
      )
      expect(driftedRaw).not.toBe(cleanRaw)
      writeFileSync(wranglerPath, driftedRaw, 'utf8')

      const driftCheck = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(driftCheck.exitCode).toBe(EXIT_CODES.OK)
      const driftEnv = JSON.parse(driftCheck.stdout) as {
        notices: string[]
        data: {
          passed: boolean
          dashboard_binding_drift: boolean
          findings: Array<{ code: string; severity: string; message: string; file?: string }>
        }
      }
      expect(driftEnv.data.passed).toBe(true)
      expect(driftEnv.data.dashboard_binding_drift).toBe(true)
      const finding = driftEnv.data.findings.find(
        (f) => f.code === 'DEPRECATED_DASHBOARD_SERVICE_BINDING',
      )
      expect(finding).toBeDefined()
      expect(finding?.severity).toBe('warning')
      expect(finding?.file).toBe('wrangler.jsonc')
      expect(finding?.message).toContain('aisaas-dashboard-sandbox')
      expect(finding?.message).toContain('aisaas-dashboard')
      expect(driftEnv.notices.some((n) => n.includes('aisaas-dashboard-sandbox'))).toBe(true)

      // 3. Also detects deprecated binding in wrangler.toml (ignoring commented lines)
      const tomlDir = makeTempDir('aisaas-v0214-toml-')
      writeFileSync(
        join(tomlDir, 'wrangler.toml'),
        `name = "toml-demo"

# comment mentioning service = "aisaas-dashboard-sandbox" should be ignored
[env.sandbox]
name = "toml-demo-sandbox"

[[env.sandbox.services]]
binding = "DASHBOARD"
service = "aisaas-dashboard-sandbox"

[env.production]
name = "toml-demo-production"

[[env.production.services]]
binding = "DASHBOARD"
service = "aisaas-dashboard"
`,
        'utf8',
      )

      const tomlCheck = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', tomlDir, '--json'])
      expect(tomlCheck.exitCode).toBe(EXIT_CODES.OK)
      const tomlData = JSON.parse(tomlCheck.stdout).data as {
        dashboard_binding_drift: boolean
        findings: Array<{ code: string; message: string; file?: string }>
      }
      expect(tomlData.dashboard_binding_drift).toBe(true)
      expect(
        tomlData.findings.filter((f) => f.code === 'DEPRECATED_DASHBOARD_SERVICE_BINDING'),
      ).toHaveLength(1)
      expect(tomlData.findings[0]?.file).toBe('wrangler.toml')
    })

    it('app.upgrade previews deprecated dashboard binding in --dry-run and rewrites to aisaas-dashboard on --apply for both jsonc and toml', async () => {
      const appDir = await initSampleApp('Upgrade Plane Demo')
      const wranglerPath = join(appDir, 'wrangler.jsonc')
      const origRaw = readFileSync(wranglerPath, 'utf8')
      const driftedRaw = origRaw.replace(
        '// "services": [{ "binding": "DASHBOARD", "service": "aisaas-dashboard" }],',
        '// keep comment mentioning aisaas-dashboard-sandbox\n      "services": [\n        {\n          "binding": "DASHBOARD",\n          "service": "aisaas-dashboard-sandbox"\n        }\n      ],',
      )
      writeFileSync(wranglerPath, driftedRaw, 'utf8')

      // 1. --dry-run previews without modifying wrangler.jsonc
      const dryRes = await runCli(['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'])
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const dryEnv = JSON.parse(dryRes.stdout) as {
        notices: string[]
        data: {
          applied: boolean
          wrangler_changes: Array<{
            file: string
            scope: string
            binding: string
            kind: string
            from: string
            to: string
            applied: boolean
          }>
          template_drift: {
            deprecated_dashboard_service_bindings: Array<{
              scope: string
              binding: string
              from: string
              to: string
              resolved: boolean
            }>
            has_wrangler_drift: boolean
          }
        }
      }
      expect(dryEnv.data.applied).toBe(false)
      expect(dryEnv.data.wrangler_changes).toEqual([
        expect.objectContaining({
          file: 'wrangler.jsonc',
          scope: 'env.sandbox',
          binding: 'DASHBOARD',
          kind: 'deprecated_dashboard_service_binding',
          from: 'aisaas-dashboard-sandbox',
          to: 'aisaas-dashboard',
          applied: false,
        }),
      ])
      expect(dryEnv.data.template_drift.has_wrangler_drift).toBe(true)
      expect(dryEnv.data.template_drift.deprecated_dashboard_service_bindings).toEqual([
        expect.objectContaining({
          scope: 'env.sandbox',
          binding: 'DASHBOARD',
          from: 'aisaas-dashboard-sandbox',
          to: 'aisaas-dashboard',
          resolved: false,
        }),
      ])
      expect(dryEnv.notices.some((n) => n.includes('aisaas-dashboard-sandbox'))).toBe(true)
      expect(readFileSync(wranglerPath, 'utf8')).toBe(driftedRaw)

      // 2. --apply rewrites service to aisaas-dashboard while preserving comments
      const applyRes = await runCli(['project', 'upgrade', '--dir', appDir, '--apply', '--json'])
      expect(applyRes.exitCode).toBe(EXIT_CODES.OK)
      const applyEnv = JSON.parse(applyRes.stdout) as typeof dryEnv
      expect(applyEnv.data.applied).toBe(true)
      expect(applyEnv.data.wrangler_changes).toEqual([
        expect.objectContaining({
          file: 'wrangler.jsonc',
          scope: 'env.sandbox',
          binding: 'DASHBOARD',
          from: 'aisaas-dashboard-sandbox',
          to: 'aisaas-dashboard',
          applied: true,
        }),
      ])
      expect(applyEnv.data.template_drift.has_wrangler_drift).toBe(false)
      expect(applyEnv.data.template_drift.deprecated_dashboard_service_bindings[0]?.resolved).toBe(true)
      expect(applyEnv.notices.some((n) => n.includes('Updated deprecated Control Plane service binding'))).toBe(
        true,
      )

      const updatedRaw = readFileSync(wranglerPath, 'utf8')
      expect(updatedRaw).toContain('// keep comment mentioning aisaas-dashboard-sandbox')
      expect(inspectDeprecatedDashboardServiceBindings(appDir).bindings).toEqual([])

      // 3. Re-running env.check and app.upgrade --dry-run confirms drift is resolved
      const afterCheck = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(JSON.parse(afterCheck.stdout).data.dashboard_binding_drift).toBe(false)

      const afterDry = await runCli(['project', 'upgrade', '--dir', appDir, '--dry-run', '--json'])
      const afterDryData = JSON.parse(afterDry.stdout).data as typeof dryEnv.data
      expect(afterDryData.wrangler_changes).toEqual([])
      expect(afterDryData.template_drift.has_wrangler_drift).toBe(false)
      expect(afterDryData.template_drift.deprecated_dashboard_service_bindings).toEqual([])

      // 4. Patching wrangler.toml directly preserves comments & single/double quotes
      const rawToml = `name = "toml-upgrade"
# service = "aisaas-dashboard-sandbox"

[[env.sandbox.services]]
binding = "DASHBOARD"
service = 'aisaas-dashboard-sandbox'

[[env.production.services]]
binding = "DASHBOARD"
service = "aisaas-dashboard"
`
      const patchedToml = patchDeprecatedDashboardServiceBinding(rawToml, '/tmp/wrangler.toml')
      expect(patchedToml.patched).toBe(true)
      expect(patchedToml.replacements).toBe(1)
      expect(patchedToml.content).toContain('# service = "aisaas-dashboard-sandbox"')
      expect(patchedToml.content).toContain("service = 'aisaas-dashboard'")
    })
  })

  describe('TK-6121a07ddcd3: env.check distinguishes remote secret names from locally verified Paddle key prefixes', () => {
    it('reports unknown_remote_name_only and paddle_key_prefix_ok=null (never true) when Paddle keys exist only remotely', async () => {
      const appDir = await initSampleApp('Remote Secrets App')
      const mockWrangler = makeMockWranglerSecretList([
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'PADDLE_API_KEY',
        'PADDLE_CLIENT_TOKEN',
        'PADDLE_WEBHOOK_SECRET',
        'PADDLE_PRICE_ID',
      ])

      const prevBin = process.env.AISAAS_WRANGLER_BIN
      try {
        process.env.AISAAS_WRANGLER_BIN = mockWrangler

        // 1. Offline without local keys -> not_configured & null
        const offlineRes = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
        expect(offlineRes.exitCode).toBe(EXIT_CODES.OK)
        const offlineCreds = JSON.parse(offlineRes.stdout).data.credentials_readiness as {
          paddle_key_prefix_ok: boolean | null
          paddle_key_prefix_status: string
          paddle_key_inspections: unknown[]
        }
        expect(offlineCreds.paddle_key_prefix_status).toBe('not_configured')
        expect(offlineCreds.paddle_key_prefix_ok).toBeNull()
        expect(offlineCreds.paddle_key_inspections).toEqual([])

        // 2. With --remote-secrets (names only, no local values) -> unknown_remote_name_only & null
        const remoteRes = await runCli(['project', 'env', 'check',
          '--env',
          'sandbox',
          '--remote-secrets',
          '--dir',
          appDir,
          '--json',
        ])
        expect(remoteRes.exitCode).toBe(EXIT_CODES.OK)
        const remoteEnv = JSON.parse(remoteRes.stdout) as {
          notices: string[]
          data: {
            credentials_readiness: {
              paddle_key_prefix_ok: boolean | null
              paddle_key_prefix_status: string
              paddle_key_prefix_notice?: string
              paddle_keys_found: string[]
              paddle_key_inspections: Array<{
                key: string
                inspection: string
                value_inspected: boolean
                prefix_checked: boolean
                prefix_ok: boolean | null
              }>
            }
          }
        }
        const creds = remoteEnv.data.credentials_readiness
        expect(creds.paddle_key_prefix_status).toBe('unknown_remote_name_only')
        expect(creds.paddle_key_prefix_ok).toBeNull()
        expect(creds.paddle_keys_found).toEqual([
          'PADDLE_API_KEY',
          'PADDLE_CLIENT_TOKEN',
          'PADDLE_PRICE_ID',
          'PADDLE_WEBHOOK_SECRET',
        ])
        expect(creds.paddle_key_inspections).toHaveLength(4)
        for (const item of creds.paddle_key_inspections) {
          expect(item.inspection).toBe('remote_name_only')
          expect(item.value_inspected).toBe(false)
          expect(item.prefix_checked).toBe(false)
          expect(item.prefix_ok).toBeNull()
        }
        expect(creds.paddle_key_prefix_notice).toContain('only returns secret names')
        expect(creds.paddle_key_prefix_notice).toContain('could NOT be verified')
        expect(
          remoteEnv.notices.some(
            (n) => n.includes('Secret existence is confirmed remotely') && n.includes('could NOT be verified'),
          ),
        ).toBe(true)

        // 3. Mixed: PADDLE_PRICE_ID locally readable in .env.sandbox, while PADDLE_API_KEY is remote-only -> still unknown_remote_name_only & null
        writeFileSync(join(appDir, '.env.sandbox'), 'PADDLE_PRICE_ID=pri_01localprice\n', 'utf8')
        const mixedRes = await runCli(['project', 'env', 'check',
          '--env',
          'sandbox',
          '--remote-secrets',
          '--dir',
          appDir,
          '--json',
        ])
        expect(mixedRes.exitCode).toBe(EXIT_CODES.OK)
        const mixedCreds = JSON.parse(mixedRes.stdout).data.credentials_readiness as typeof creds
        expect(mixedCreds.paddle_key_prefix_status).toBe('unknown_remote_name_only')
        expect(mixedCreds.paddle_key_prefix_ok).toBeNull()
        const priceInsp = mixedCreds.paddle_key_inspections.find((i) => i.key === 'PADDLE_PRICE_ID')
        const apiKeyInsp = mixedCreds.paddle_key_inspections.find((i) => i.key === 'PADDLE_API_KEY')
        expect(priceInsp?.inspection).toBe('value_inspected_local')
        expect(priceInsp?.value_inspected).toBe(true)
        expect(apiKeyInsp?.inspection).toBe('remote_name_only')
        expect(apiKeyInsp?.value_inspected).toBe(false)

        // 4. All Paddle credentials locally readable with valid sandbox prefixes -> verified & true
        writeFileSync(
          join(appDir, '.env.sandbox'),
          [
            'PADDLE_API_KEY=pdl_sdbx_apikey_valid_local_123456',
            'PADDLE_CLIENT_TOKEN=test_client_token_valid_123456',
            'PADDLE_WEBHOOK_SECRET=pdl_ntfset_01validsecret',
            'PADDLE_PRICE_ID=pri_01localprice',
            '',
          ].join('\n'),
          'utf8',
        )
        const verifiedRes = await runCli(['project', 'env', 'check',
          '--env',
          'sandbox',
          '--remote-secrets',
          '--dir',
          appDir,
          '--json',
        ])
        expect(verifiedRes.exitCode).toBe(EXIT_CODES.OK)
        const verifiedCreds = JSON.parse(verifiedRes.stdout).data.credentials_readiness as typeof creds
        expect(verifiedCreds.paddle_key_prefix_status).toBe('verified')
        expect(verifiedCreds.paddle_key_prefix_ok).toBe(true)
        expect(verifiedCreds.paddle_key_prefix_notice).toBeUndefined()

        // 5. Prefix mismatch locally -> mismatch & false (GATE_FAILED)
        writeFileSync(
          join(appDir, '.env.sandbox'),
          'PADDLE_API_KEY=pdl_live_apikey_wrong_env_999999\n',
          'utf8',
        )
        const mismatchRes = await runCli(['project', 'env', 'check', '--env', 'sandbox', '--dir', appDir, '--json'])
        expect(mismatchRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
        expect(mismatchRes.stdout).not.toContain('pdl_live_apikey_wrong_env_999999')
        const mismatchCreds = JSON.parse(mismatchRes.stdout).data.credentials_readiness as typeof creds
        expect(mismatchCreds.paddle_key_prefix_status).toBe('mismatch')
        expect(mismatchCreds.paddle_key_prefix_ok).toBe(false)
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
      }
    }, 20000)
  })

  describe('TK-1f79574ca202: env.check --verify-paddle read-only Paddle catalog alignment', () => {
    it('exposes --verify-paddle in env.check schema and reports PADDLE_API_KEY_VALUE_UNAVAILABLE_REMOTELY when key is not locally readable', async () => {
      const appDir = await initSampleApp('Catalog Remote Only')
      const { registry } = createCliRuntime({ cwd: appDir })
      const spec = registry.getById('project.env.check')?.spec
      const inProps = spec?.inputSchema?.properties as Record<string, { type?: string }> | undefined
      const outProps = spec?.outputSchema?.properties as Record<string, { type?: string }> | undefined
      expect(inProps?.['verify-paddle']?.type).toBe('boolean')
      expect(outProps?.dashboard_binding_drift?.type).toBe('boolean')
      expect(outProps?.paddle_catalog_check?.type).toBe('object')

      const fetchSpy = vi.fn()
      vi.stubGlobal('fetch', fetchSpy)

      const mockWrangler = makeMockWranglerSecretList(['PADDLE_API_KEY', 'PADDLE_PRICE_ID'])
      const prevBin = process.env.AISAAS_WRANGLER_BIN
      const prevApiKey = process.env.PADDLE_API_KEY
      delete process.env.PADDLE_API_KEY
      try {
        process.env.AISAAS_WRANGLER_BIN = mockWrangler

        const res = await runCli(['project', 'env', 'check',
          '--env',
          'sandbox',
          '--remote-secrets',
          '--verify-paddle',
          '--dir',
          appDir,
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        expect(fetchSpy).not.toHaveBeenCalled()

        const env = JSON.parse(res.stdout) as {
          verdict: string
          notices: string[]
          data: {
            paddle_catalog_check: {
              checked: boolean
              env: string
              reason?: string
              prices: unknown[]
              warnings: string[]
              errors: string[]
            }
          }
        }
        expect(env.verdict).toBe('inconclusive')
        expect(env.data.paddle_catalog_check.checked).toBe(false)
        expect(env.data.paddle_catalog_check.reason).toBe('PADDLE_API_KEY_VALUE_UNAVAILABLE_REMOTELY')
        expect(env.data.paddle_catalog_check.prices).toEqual([])
        expect(env.notices.some((n) => n.includes('PADDLE_API_KEY value is not readable locally'))).toBe(true)
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
        if (prevApiKey !== undefined) process.env.PADDLE_API_KEY = prevApiKey
      }
    })

    it('verifies matching Paddle sandbox catalog via GET /prices/{priceId}?include=product against sandbox-api.paddle.com', async () => {
      const appDir = await initSampleApp('ReturnFlow')
      const sandboxApiKey = 'pdl_sdbx_apikey_catalog_ok_secret'
      writeFileSync(
        join(appDir, '.env.sandbox'),
        [
          `PADDLE_API_KEY=${sandboxApiKey}`,
          'PADDLE_MONTHLY_PRICE_ID=pri_01returnflow_monthly',
          'PADDLE_LIFETIME_PRICE_ID=pri_01returnflow_lifetime',
          '',
        ].join('\n'),
        'utf8',
      )

      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        expect(init?.method).toBe('GET')
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${sandboxApiKey}`)
        if (url === 'https://sandbox-api.paddle.com/prices/pri_01returnflow_monthly?include=product') {
          return new Response(
            JSON.stringify({
              data: {
                id: 'pri_01returnflow_monthly',
                product_id: 'pro_01returnflow',
                status: 'active',
                billing_cycle: { interval: 'month', frequency: 1 },
                unit_price: { amount: '1900', currency_code: 'USD' },
                product: { id: 'pro_01returnflow', name: 'ReturnFlow Pro Monthly', status: 'active' },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url === 'https://sandbox-api.paddle.com/prices/pri_01returnflow_lifetime?include=product') {
          return new Response(
            JSON.stringify({
              data: {
                id: 'pri_01returnflow_lifetime',
                product_id: 'pro_01returnflow_lt',
                status: 'active',
                billing_cycle: null,
                unit_price: { amount: '4900', currency_code: 'USD' },
                product: { id: 'pro_01returnflow_lt', name: 'ReturnFlow Lifetime Pass', status: 'active' },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('Not found', { status: 404 })
      })
      vi.stubGlobal('fetch', fetchMock)

      const res = await runCli(['project', 'env', 'check',
        '--env',
        'sandbox',
        '--verify-paddle',
        '--dir',
        appDir,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      expect(res.stdout).not.toContain(sandboxApiKey)
      expect(fetchMock).toHaveBeenCalledTimes(2)

      const data = JSON.parse(res.stdout).data as {
        passed: boolean
        paddle_catalog_check: {
          checked: boolean
          env: string
          api_base_url: string
          prices: Array<{
            key: string
            price_id: string
            product_id: string
            product_name: string
            amount: string
            currency: string
            billing_cycle: { interval: string; frequency: number } | null
            status: string
            app_name_match: boolean
          }>
          warnings: string[]
          errors: string[]
        }
      }
      expect(data.passed).toBe(true)
      expect(data.paddle_catalog_check.checked).toBe(true)
      expect(data.paddle_catalog_check.env).toBe('sandbox')
      expect(data.paddle_catalog_check.api_base_url).toBe('https://sandbox-api.paddle.com')
      expect(data.paddle_catalog_check.warnings).toEqual([])
      expect(data.paddle_catalog_check.errors).toEqual([])
      expect(data.paddle_catalog_check.prices).toEqual([
        expect.objectContaining({
          key: 'PADDLE_LIFETIME_PRICE_ID',
          price_id: 'pri_01returnflow_lifetime',
          product_id: 'pro_01returnflow_lt',
          product_name: 'ReturnFlow Lifetime Pass',
          amount: '4900',
          currency: 'USD',
          billing_cycle: null,
          status: 'active',
          app_name_match: true,
        }),
        expect.objectContaining({
          key: 'PADDLE_MONTHLY_PRICE_ID',
          price_id: 'pri_01returnflow_monthly',
          product_id: 'pro_01returnflow',
          product_name: 'ReturnFlow Pro Monthly',
          amount: '1900',
          currency: 'USD',
          billing_cycle: { interval: 'month', frequency: 1 },
          status: 'active',
          app_name_match: true,
        }),
      ])
    })

    it('flags shared fixture product mismatch (e.g. DTCShield) and price drift as warning in sandbox and blocking error in production', async () => {
      const appDir = await initSampleApp('ReturnFlow')

      const sdbxKey = 'pdl_sdbx_apikey_fixture_mismatch_123'
      const liveKey = 'pdl_live_apikey_fixture_mismatch_456'
      writeFileSync(
        join(appDir, '.env.sandbox'),
        `PADDLE_API_KEY=${sdbxKey}\nPADDLE_PRICE_ID=pri_01shared_dtcshield\n`,
        'utf8',
      )
      writeFileSync(
        join(appDir, '.env.production'),
        `PADDLE_API_KEY=${liveKey}\nPADDLE_PRICE_ID=pri_01shared_dtcshield\n`,
        'utf8',
      )

      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input)
        expect(url).toMatch(
          /^https:\/\/(?:sandbox-api|api)\.paddle\.com\/prices\/pri_01shared_dtcshield\?include=product$/,
        )
        return new Response(
          JSON.stringify({
            data: {
              id: 'pri_01shared_dtcshield',
              product_id: 'pro_01dtcshield',
              status: 'active',
              billing_cycle: { interval: 'month', frequency: 1 },
              unit_price: { amount: '2900', currency_code: 'USD' },
              product: { id: 'pro_01dtcshield', name: 'DTCShield Pro Monthly', status: 'active' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      })
      vi.stubGlobal('fetch', fetchMock)

      // 1. Sandbox: warning only (non-blocking)
      const sbRes = await runCli(['project', 'env', 'check',
        '--env',
        'sandbox',
        '--verify-paddle',
        '--dir',
        appDir,
        '--json',
      ])
      expect(sbRes.exitCode).toBe(EXIT_CODES.OK)
      expect(sbRes.stdout).not.toContain(sdbxKey)
      const sbEnv = JSON.parse(sbRes.stdout) as {
        notices: string[]
        data: {
          passed: boolean
          findings: Array<{ code: string; severity: string; message: string }>
          paddle_catalog_check: {
            checked: boolean
            api_base_url: string
            prices: Array<{ app_name_match: boolean; product_name: string; amount: string }>
            warnings: string[]
            errors: string[]
          }
        }
      }
      expect(sbEnv.data.passed).toBe(true)
      expect(sbEnv.data.paddle_catalog_check.checked).toBe(true)
      expect(sbEnv.data.paddle_catalog_check.api_base_url).toBe('https://sandbox-api.paddle.com')
      expect(sbEnv.data.paddle_catalog_check.prices[0]?.app_name_match).toBe(false)
      expect(sbEnv.data.paddle_catalog_check.prices[0]?.product_name).toBe('DTCShield Pro Monthly')
      expect(sbEnv.data.paddle_catalog_check.errors).toEqual([])
      expect(
        sbEnv.data.paddle_catalog_check.warnings.some((w) => w.includes('DTCShield Pro Monthly')),
      ).toBe(true)
      expect(
        sbEnv.data.findings.some(
          (f) => f.code === 'PADDLE_CATALOG_APP_MISMATCH' && f.severity === 'warning',
        ),
      ).toBe(true)
      expect(
        sbEnv.data.findings.some(
          (f) => f.code === 'PADDLE_CATALOG_PRICE_MISMATCH' && f.severity === 'warning',
        ),
      ).toBe(true)

      // 2. Production: calls api.paddle.com and blocks with GATE_FAILED!
      const prodRes = await runCli(['project', 'env', 'check',
        '--env',
        'production',
        '--verify-paddle',
        '--dir',
        appDir,
        '--json',
      ])
      expect(prodRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(prodRes.stdout).not.toContain(liveKey)
      const prodData = JSON.parse(prodRes.stdout).data as typeof sbEnv.data
      expect(prodData.passed).toBe(false)
      expect(prodData.paddle_catalog_check.checked).toBe(true)
      expect(prodData.paddle_catalog_check.api_base_url).toBe('https://api.paddle.com')
      expect(prodData.paddle_catalog_check.prices[0]?.app_name_match).toBe(false)
      expect(prodData.paddle_catalog_check.warnings).toEqual([])
      expect(
        prodData.paddle_catalog_check.errors.some((e) => e.includes('DTCShield Pro Monthly')),
      ).toBe(true)
      expect(
        prodData.findings.some(
          (f) => f.code === 'PADDLE_CATALOG_APP_MISMATCH' && f.severity === 'error',
        ),
      ).toBe(true)
      expect(
        prodData.findings.some(
          (f) => f.code === 'PADDLE_CATALOG_PRICE_MISMATCH' && f.severity === 'error',
        ),
      ).toBe(true)
    })

    it('redacts PADDLE_API_KEY when Paddle API returns an error or network failure', async () => {
      const appDir = await initSampleApp('Redaction Check')
      const secretKey = 'pdl_sdbx_apikey_never_leak_987654'
      writeFileSync(
        join(appDir, '.env.sandbox'),
        `PADDLE_API_KEY=${secretKey}\nPADDLE_PRICE_ID=pri_01missing\n`,
        'utf8',
      )

      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({
              error: { code: 'authentication_failed', detail: `Rejected key ${secretKey}` },
            }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          ),
        ),
      )

      const res = await runCli(['project', 'env', 'check',
        '--env',
        'sandbox',
        '--verify-paddle',
        '--dir',
        appDir,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect(res.stdout).not.toContain(secretKey)
      expect(res.stderr).not.toContain(secretKey)
      const data = JSON.parse(res.stdout).data as {
        paddle_catalog_check: { checked: boolean; errors: string[] }
      }
      expect(data.paddle_catalog_check.checked).toBe(true)
      expect(data.paddle_catalog_check.errors[0]).toContain('***REDACTED***')
    })
  })
})
