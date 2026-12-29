import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runWranglerWithAuthFallback } from '../core/wrangler.js'
import { runCli } from '../index.js'
import { resolveWranglerDeploymentTarget } from '../services/project/deploy/index.js'

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../../../..')
const TEMP_BASE = process.env.TMPDIR || '/var/tmp'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(TEMP_BASE, prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function createSingleEnvProductionSite(opts: {
  vars: Record<string, string>
  includeSandboxEnv?: boolean
  includeLivePaddleKey?: boolean
}): string {
  const dir = makeTempDir('aisaas-tk-e67938a3-single-')
  mkdirSync(join(dir, '.aisaas'), { recursive: true })
  mkdirSync(join(dir, 'worker', 'src'), { recursive: true })
  mkdirSync(join(dir, 'worker', 'public', 'pages'), { recursive: true })

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'dtcshield-prod-fixture', version: '1.0.0', private: true }, null, 2),
    'utf8',
  )

  writeFileSync(
    join(dir, 'aisaas.config.ts'),
    `export default {
  projectId: 'dtcshield-prod-fixture',
  workerConfig: 'worker/wrangler.jsonc',
  trackingFile: 'worker/src/analytics.ts',
  capabilities: [],
}
`,
    'utf8',
  )

  writeFileSync(
    join(dir, '.aisaas', 'profile.yaml'),
    `project_id: dtcshield-prod-fixture
display_name: DTCShield Fixture
adoption_tier: tier1
capabilities: []
funnels:
  - id: primary
    steps: [landing_view]
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'worker', 'src', 'analytics.ts'),
    `export const ALLOWED_EVENTS = ['landing_view'] as const
export function track(event: string) { return event }
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'worker', 'src', 'index.ts'),
    `export default {
  async fetch(req: Request) {
    const url = new URL(req.url)
    if (url.pathname === '/robots.txt') return new Response('User-agent: *\\nAllow: /')
    if (url.pathname === '/llms.txt') return new Response('# DTCShield Fixture')
    if (url.pathname === '/sitemap.xml') return new Response('<urlset/>')
    return new Response('<html><head><title>DTCShield</title><meta name="description" content="Check"/><link rel="canonical" href="https://dtcshield.example/"/></head><body><h1>DTCShield</h1></body></html>', { headers: { 'content-type': 'text/html' } })
  }
}
`,
    'utf8',
  )

  writeFileSync(
    join(dir, 'worker', 'public', 'pages', 'home.html'),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>DTCShield Fixture</title>
    <meta name="description" content="Fixture description for single-env production verify." />
    <link rel="canonical" href="https://dtcshield.example/" />
  </head>
  <body>
    <main><h1>DTCShield Fixture</h1></main>
  </body>
</html>
`,
    'utf8',
  )

  const wranglerObj: Record<string, unknown> = {
    name: 'dtcshield-api',
    main: 'src/index.ts',
    compatibility_date: '2025-12-01',
    d1_databases: [
      {
        binding: 'DB',
        database_name: 'dtcshield-prod',
        database_id: '11111111-2222-4333-8444-555555555555',
      },
    ],
    vars: opts.vars,
  }
  if (opts.includeSandboxEnv) {
    wranglerObj.env = {
      sandbox: {
        name: 'dtcshield-api-sandbox',
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'dtcshield-sandbox',
            database_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          },
        ],
        vars: { AISAAS_ENV: 'sandbox' },
      },
    }
  }
  writeFileSync(
    join(dir, 'worker', 'wrangler.jsonc'),
    JSON.stringify(wranglerObj, null, 2) + '\n',
    'utf8',
  )

  if (opts.includeLivePaddleKey) {
    // Deliberately synthetic placeholder matching live prefix regex; NOT a real key
    writeFileSync(
      join(dir, '.dev.vars'),
      'PADDLE_API_KEY=pdl_live_apikey_000000000000000000000000\n',
      'utf8',
    )
  }

  return dir
}

function createMultiEnvSite(opts?: { envs?: Record<string, unknown> }): string {
  const dir = makeTempDir('aisaas-tk-e67938a3-multi-')
  mkdirSync(join(dir, '.aisaas'), { recursive: true })
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'dist'), { recursive: true })

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'aisaaskit-site-fixture', version: '1.0.0', private: true }, null, 2),
    'utf8',
  )
  writeFileSync(
    join(dir, 'aisaas.config.ts'),
    `export default { projectId: 'aisaaskit-site-fixture', capabilities: [] }\n`,
    'utf8',
  )
  writeFileSync(
    join(dir, '.aisaas', 'profile.yaml'),
    `project_id: aisaaskit-site-fixture\ndisplay_name: Multi-Env Fixture\ncapabilities: []\nfunnels: []\n`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'src', 'index.ts'),
    'export default { fetch() { return new Response("ok") } }\n',
    'utf8',
  )
  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    `{
  // Top-level defaults to local dev worker
  "name": "aisaaskit-site-local",
  "main": "src/index.ts",
  "compatibility_date": "2025-12-01",
  "vars": {
    "ENVIRONMENT": "local"
  },
  "env": ${JSON.stringify(
    opts?.envs ?? {
      sandbox: {
        name: 'aisaaskit-site-sandbox',
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'aisaaskit-site-sandbox',
            database_id: '22222222-3333-4444-8555-666666666666',
          },
        ],
        vars: { ENVIRONMENT: 'sandbox' },
      },
      production: {
        name: 'aisaaskit-site-prod',
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'aisaaskit-site-prod',
            database_id: '33333333-4444-4555-8666-777777777777',
          },
        ],
        vars: { ENVIRONMENT: 'production' },
      },
    },
    null,
    4,
  )}
}
`,
    'utf8',
  )
  return dir
}

function makeMockWranglerBin(dir: string): string {
  const mockBin = join(dir, 'mock-wrangler.sh')
  writeFileSync(
    mockBin,
    `#!/usr/bin/env bash
echo "ARGS:$*"
exit 0
`,
    'utf8',
  )
  chmodSync(mockBin, 0o755)
  return mockBin
}

describe('TK-e67938a3d39f: project verify single-env production inference & multi-env explicit --env guard', () => {
  it('infers target env=production with notice when --env is omitted, env.sandbox is absent, and top-level vars declare AISAAS_ENV=production', async () => {
    const dir = createSingleEnvProductionSite({
      vars: { AISAAS_ENV: 'production' },
      includeLivePaddleKey: true,
    })
    const res = await runCli(['project', 'verify', '--dir', dir, '--json'])
    const env = JSON.parse(res.stdout) as {
      verdict: string
      notices: string[]
      data: {
        target_env?: string
        checks: Array<{ id: string; passed: boolean; message: string; details?: Array<{ code: string }> }>
      }
    }
    const iso = env.data.checks.find((c) => c.id === 'env.isolation')
    expect(iso?.passed).toBe(true)
    expect(iso?.message).toContain('production')
    expect(iso?.message.toLowerCase()).toContain('inferred')
    expect(iso?.details?.some((f) => f.code === 'PADDLE_LIVE_KEY_IN_SANDBOX')).toBe(false)
    expect(env.notices.some((n) => n.includes('env="production"') && n.includes('AISAAS_ENV'))).toBe(true)
  })

  it('infers target env=production when top-level vars declare ENVIRONMENT=production and no env.sandbox block exists', async () => {
    const dir = createSingleEnvProductionSite({
      vars: { ENVIRONMENT: 'production' },
      includeLivePaddleKey: true,
    })
    const res = await runCli(['project', 'verify', '--dir', dir, '--json'])
    const env = JSON.parse(res.stdout) as {
      notices: string[]
      data: {
        checks: Array<{ id: string; passed: boolean; message: string }>
      }
    }
    const iso = env.data.checks.find((c) => c.id === 'env.isolation')
    expect(iso?.passed).toBe(true)
    expect(env.notices.some((n) => n.includes('env="production"') && n.includes('ENVIRONMENT'))).toBe(true)
  })

  it('keeps explicit --env sandbox failing PADDLE_LIVE_KEY_IN_SANDBOX even when top-level vars declare AISAAS_ENV=production', async () => {
    const dir = createSingleEnvProductionSite({
      vars: { AISAAS_ENV: 'production' },
      includeLivePaddleKey: true,
    })
    const res = await runCli(['project', 'verify', '--env', 'sandbox', '--dir', dir, '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const env = JSON.parse(res.stdout) as {
      data: {
        checks: Array<{ id: string; passed: boolean; details?: Array<{ code: string }> }>
      }
    }
    const iso = env.data.checks.find((c) => c.id === 'env.isolation')
    expect(iso?.passed).toBe(false)
    expect(iso?.details?.some((f) => f.code === 'PADDLE_LIVE_KEY_IN_SANDBOX')).toBe(true)
  })

  it('does not infer production when env.sandbox exists or AISAAS_ENV=sandbox takes precedence over ENVIRONMENT=production', async () => {
    const withSandbox = createSingleEnvProductionSite({
      vars: { AISAAS_ENV: 'production' },
      includeSandboxEnv: true,
      includeLivePaddleKey: true,
    })
    const res1 = await runCli(['project', 'verify', '--dir', withSandbox, '--json'])
    const env1 = JSON.parse(res1.stdout) as {
      data: {
        checks: Array<{ id: string; passed: boolean; details?: Array<{ code: string }> }>
      }
    }
    expect(env1.data.checks.find((c) => c.id === 'env.isolation')?.passed).toBe(false)

    const aisaasSandbox = createSingleEnvProductionSite({
      vars: { AISAAS_ENV: 'sandbox', ENVIRONMENT: 'production' },
      includeLivePaddleKey: true,
    })
    const res2 = await runCli(['project', 'verify', '--dir', aisaasSandbox, '--json'])
    const env2 = JSON.parse(res2.stdout) as {
      data: {
        checks: Array<{ id: string; passed: boolean; details?: Array<{ code: string }> }>
      }
    }
    expect(env2.data.checks.find((c) => c.id === 'env.isolation')?.passed).toBe(false)
  })

  it('blocks runWranglerWithAuthFallback deploy & secret put/bulk/delete without --env on multi-env wrangler.jsonc', () => {
    const multiDir = createMultiEnvSite()
    const singleDir = createSingleEnvProductionSite({ vars: { AISAAS_ENV: 'production' } })
    const mockBin = makeMockWranglerBin(multiDir)
    const prevBin = process.env.AISAAS_WRANGLER_BIN
    try {
      process.env.AISAAS_WRANGLER_BIN = mockBin

      // 1. Multi-env without --env MUST fail closed for deploy and secret mutations
      expect(() =>
        runWranglerWithAuthFallback(['deploy', '--config', 'wrangler.jsonc'], { cwd: multiDir }),
      ).toThrow(/WRANGLER_EXPLICIT_ENV_REQUIRED|explicit --env/i)

      expect(() =>
        runWranglerWithAuthFallback(['secret', 'put', 'API_KEY'], {
          cwd: multiDir,
          input: 'dummy\n',
        }),
      ).toThrow(/production.*sandbox|explicit --env/i)

      expect(() =>
        runWranglerWithAuthFallback(['secret', 'bulk', 'secrets.json'], { cwd: multiDir }),
      ).toThrow(/explicit --env/i)

      expect(() =>
        runWranglerWithAuthFallback(['secret', 'delete', 'API_KEY'], { cwd: multiDir }),
      ).toThrow(/explicit --env/i)

      // 2. Multi-env WITH explicit --env production|sandbox succeeds
      const prodRes = runWranglerWithAuthFallback(
        ['deploy', '--config', 'wrangler.jsonc', '--env', 'production'],
        { cwd: multiDir },
      )
      expect(prodRes.status).toBe(0)
      expect(prodRes.stdout).toContain('--env production')

      const sbRes = runWranglerWithAuthFallback(['secret', 'put', 'API_KEY', '-e', 'sandbox'], {
        cwd: multiDir,
        input: 'dummy\n',
      })
      expect(sbRes.status).toBe(0)

      // 3. Explicit opt-in allowImplicitDefaultEnv works when callers intentionally target top-level
      const optInRes = runWranglerWithAuthFallback(['deploy', '--config', 'wrangler.jsonc'], {
        cwd: multiDir,
        allowImplicitDefaultEnv: true,
      })
      expect(optInRes.status).toBe(0)

      // 4. Single-env wrangler.jsonc (no named env blocks) still works without --env
      const singleRes = runWranglerWithAuthFallback(
        ['deploy', '--config', 'worker/wrangler.jsonc'],
        { cwd: singleDir },
      )
      expect(singleRes.status).toBe(0)
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
    }
  })

  it('emits preflight warnings/guards in deploy helpers for multi-env wrangler.jsonc', async () => {
    const multiDir = createMultiEnvSite()
    const targetLocal = resolveWranglerDeploymentTarget(multiDir, 'local')
    expect(targetLocal.preflightWarning).toBeTruthy()
    expect(targetLocal.preflightWarning).toContain('production')
    expect(targetLocal.preflightWarning).toContain('sandbox')

    const targetProd = resolveWranglerDeploymentTarget(multiDir, 'production')
    expect(targetProd.envArgs).toEqual(['--config', 'wrangler.jsonc', '--env', 'production'])
    expect(targetProd.preflightWarning).toBeNull()

    // Multi-env config with only env.sandbox must reject missing env.production
    const sandboxOnlyMulti = createMultiEnvSite({
      envs: {
        sandbox: {
          name: 'only-sandbox',
          vars: { ENVIRONMENT: 'sandbox' },
        },
      },
    })
    expect(() => resolveWranglerDeploymentTarget(sandboxOnlyMulti, 'production')).toThrow(
      /not defined|TARGET_ENV_NOT_CONFIGURED/i,
    )

    // deploy status without explicit --env warns when named env blocks exist
    const statusRes = await runCli(['project', 'deploy', 'status', '--dir', multiDir, '--json'])
    expect(statusRes.exitCode).toBe(EXIT_CODES.OK)
    const statusEnv = JSON.parse(statusRes.stdout) as { notices: string[] }
    expect(
      statusEnv.notices.some((n) => n.includes('production') && n.includes('sandbox') && n.includes('--env')),
    ).toBe(true)

    // deploy plan --env local surfaces preflight warning notice
    const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'local', '--dir', multiDir, '--json'])
    expect(planRes.exitCode).toBe(EXIT_CODES.OK)
    const planEnv = JSON.parse(planRes.stdout) as { notices: string[] }
    expect(
      planEnv.notices.some((n) => n.includes('production') && n.includes('sandbox') && n.includes('--env')),
    ).toBe(true)
  })

  it('documents explicit --env production|sandbox requirement for multi-env wrangler.jsonc in aisaaskit-dev skill', () => {
    const skillMd = readFileSync(join(REPO_ROOT, 'skills', 'aisaaskit-dev', 'SKILL.md'), 'utf8')
    const refMd = readFileSync(
      join(REPO_ROOT, 'skills', 'aisaaskit-dev', 'references', 'deploy-and-sdk-gates.md'),
      'utf8',
    )
    expect(skillMd).toMatch(/--env\s+production.*sandbox|named `env` blocks/i)
    expect(refMd).toMatch(/wrangler\s+secret\s+put.*--env\s+production/i)
    expect(refMd).toMatch(/wrangler\s+deploy.*--env\s+production/i)
  })
})
