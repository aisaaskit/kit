import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SDK_VERSION_POLICY, EXIT_CODES } from '@aisaaskit/core/contracts'
import { CLI_VERSION } from '../core/constants.js'
import { runCli } from '../index.js'
import { syncBuiltinPolicyWithCliVersion } from '../services/version-policy.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  delete process.env.AISAAS_WRANGLER_BIN
  delete process.env.CLOUDFLARE_API_TOKEN
  delete process.env.AISAAS_VERSION_POLICY_FILE
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('LoopLog CLI evolutions (SDK policy sync, db query --remote, v1 hints & positional guards)', () => {
  it('TK-c5e85a9b883a / TK-ad9d80ff55ba: keeps DEFAULT_SDK_VERSION_POLICY synced with CLI_VERSION and prevents lockfile downgrades', async () => {
    for (const pkg of ['@aisaaskit/cli', '@aisaaskit/core', '@aisaaskit/kit'] as const) {
      expect(DEFAULT_SDK_VERSION_POLICY.packages[pkg].recommended).toBe(CLI_VERSION)
      expect(DEFAULT_SDK_VERSION_POLICY.packages[pkg].latest).toBe(CLI_VERSION)
    }

    const lagging = {
      ...DEFAULT_SDK_VERSION_POLICY,
      packages: {
        '@aisaaskit/cli': { latest: '0.2.13', recommended: '0.2.13', min_required: '0.1.0', blocked_versions: [] },
        '@aisaaskit/core': { latest: '0.2.13', recommended: '0.2.13', min_required: '0.1.0', blocked_versions: [] },
        '@aisaaskit/kit': { latest: '0.2.13', recommended: '0.2.13', min_required: '0.1.0', blocked_versions: [] },
      },
    }
    const synced = syncBuiltinPolicyWithCliVersion(lagging, '0.2.99')
    expect(synced.packages['@aisaaskit/core'].recommended).toBe('0.2.99')
    expect(synced.packages['@aisaaskit/kit'].latest).toBe('0.2.99')

    // Project stuck at 0.2.13 upgrades cleanly to CLI_VERSION (0.2.14)
    const appDir = makeTempDir('aisaas-upgrade-sync-')
    writeFileSync(
      join(appDir, 'package.json'),
      JSON.stringify(
        {
          name: 'demo-upgrade',
          dependencies: {
            '@aisaaskit/core': '^0.2.13',
            '@aisaaskit/kit': '^0.2.13',
          },
        },
        null,
        2,
      ),
    )
    writeFileSync(
      join(appDir, 'aisaas.lock'),
      'lock_version: 1\ntemplate: tool-first\ncli_version: 0.2.13\ncli_api: 2.0.0\nsdk_version: 0.2.13\n',
    )

    const upRes = await runCli(['project', 'upgrade', '--dir', appDir, '--apply', '--json'])
    expect(upRes.exitCode).toBe(EXIT_CODES.OK)
    const upData = JSON.parse(upRes.stdout).data as {
      target_version: string
      lock_changes: { sdk_version: { to: string } }
    }
    expect(upData.target_version).toBe(CLI_VERSION)
    expect(upData.lock_changes.sdk_version.to).toBe(CLI_VERSION)
    const updatedPkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(updatedPkg.dependencies['@aisaaskit/core']).toBe(`^${CLI_VERSION}`)
    expect(updatedPkg.dependencies['@aisaaskit/kit']).toBe(`^${CLI_VERSION}`)

    // Project already on higher SDK version never downgrades aisaas.lock sdk_version
    const higherDir = makeTempDir('aisaas-upgrade-no-downgrade-')
    writeFileSync(
      join(higherDir, 'package.json'),
      JSON.stringify(
        {
          name: 'demo-higher',
          dependencies: {
            '@aisaaskit/core': '^9.9.9',
            '@aisaaskit/kit': '^9.9.9',
          },
        },
        null,
        2,
      ),
    )
    writeFileSync(
      join(higherDir, 'aisaas.lock'),
      'lock_version: 1\ntemplate: tool-first\ncli_version: 0.2.13\ncli_api: 2.0.0\nsdk_version: 0.2.13\n',
    )
    const higherRes = await runCli(['project', 'upgrade', '--dir', higherDir, '--apply', '--json'])
    expect(higherRes.exitCode).toBe(EXIT_CODES.OK)
    const higherLock = readFileSync(join(higherDir, 'aisaas.lock'), 'utf8')
    expect(higherLock).toContain('sdk_version: 9.9.9')
  })

  it('db query --remote executes strictly read-only remote D1 queries with OAuth fallback, multi-DB selection, and worker/wrangler.jsonc discovery', async () => {
    const repoDir = makeTempDir('aisaas-d1-remote-')
    mkdirSync(join(repoDir, 'worker'), { recursive: true })
    writeFileSync(
      join(repoDir, 'worker', 'wrangler.jsonc'),
      JSON.stringify(
        {
          name: 'demo-worker',
          d1_databases: [
            { binding: 'DB', database_name: 'demo-prod-db', database_id: '1111-2222' },
            { binding: 'SEO_DB', database_name: 'demo-seo-db', database_id: '3333-4444' },
          ],
        },
        null,
        2,
      ),
    )

    const argsLog = join(repoDir, 'wrangler-args.jsonl')
    const mockWrangler = join(repoDir, 'mock-wrangler.mjs')
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args, hasApiToken: Boolean(process.env.CLOUDFLARE_API_TOKEN) }) + '\\n');
if (process.env.CLOUDFLARE_API_TOKEN) {
  process.stderr.write('Authentication error [code: 10000]: invalid API token\\n');
  process.exit(1);
}
console.log('⛅️ wrangler 4.0.0');
console.log(JSON.stringify([{
  results: [
    { day: '2026-12-22', cnt: 12 },
    { day: '2026-12-21', cnt: 8 },
    { day: '2026-12-20', cnt: 5 }
  ],
  success: true,
  meta: { rows_read: 3 }
}]));
`,
    )
    chmodSync(mockWrangler, 0o755)
    process.env.AISAAS_WRANGLER_BIN = mockWrangler
    process.env.CLOUDFLARE_API_TOKEN = 'stale-token-to-force-oauth-fallback'

    // 1. Write SQL is rejected BEFORE calling wrangler
    const writeBlocked = await runCli([
      'db',
      'query',
      '--dir',
      repoDir,
      '--remote',
      '--sql',
      'DELETE FROM analytics_events',
      '--json',
    ])
    expect(writeBlocked.exitCode).toBe(EXIT_CODES.FORBIDDEN)
    expect(JSON.parse(writeBlocked.stdout).error.code).toBe('SQL_WRITE_FORBIDDEN')

    // 2. --env local --remote is rejected
    const badCombo = await runCli([
      'db',
      'query',
      '--dir',
      repoDir,
      '--env',
      'local',
      '--remote',
      '--sql',
      'SELECT 1',
      '--json',
    ])
    expect(badCombo.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badCombo.stdout).error.code).toBe('INVALID_FLAG_VALUE')

    // 3. Remote query executes, auto-discovers worker/wrangler.jsonc, strips stale CLOUDFLARE_API_TOKEN, honors --database & --limit
    const res = await runCli([
      'db',
      'query',
      '--dir',
      repoDir,
      '--remote',
      '--database',
      'demo-seo-db',
      '--limit',
      '2',
      '--sql',
      'SELECT day, cnt FROM stats',
      '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const body = JSON.parse(res.stdout) as {
      data: {
        mode: string
        executed: boolean
        database_name: string
        binding: string
        config_path: string
        has_env_block: boolean
        retried_without_api_token: boolean
        row_count: number
        total_rows: number
        truncated: boolean
        columns: string[]
        rows: Array<Record<string, unknown>>
      }
      notices: string[]
    }
    expect(body.data.mode).toBe('wrangler_d1_remote')
    expect(body.data.executed).toBe(true)
    expect(body.data.database_name).toBe('demo-seo-db')
    expect(body.data.binding).toBe('SEO_DB')
    expect(body.data.config_path).toBe('worker/wrangler.jsonc')
    expect(body.data.has_env_block).toBe(false)
    expect(body.data.retried_without_api_token).toBe(true)
    expect(body.data.row_count).toBe(2)
    expect(body.data.total_rows).toBe(3)
    expect(body.data.truncated).toBe(true)
    expect(body.data.columns).toEqual(['day', 'cnt'])
    expect(body.notices.some((n) => n.includes('CLOUDFLARE_API_TOKEN'))).toBe(true)

    const recordedCalls = readFileSync(argsLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { args: string[]; hasApiToken: boolean })
    expect(recordedCalls).toHaveLength(2)
    expect(recordedCalls[0]!.hasApiToken).toBe(true)
    expect(recordedCalls[1]!.hasApiToken).toBe(false)
    // Should NOT inject --env production when wrangler.jsonc has no env.production block
    expect(recordedCalls[1]!.args).not.toContain('--env')
    expect(recordedCalls[1]!.args).toContain('demo-seo-db')

    // 4. Without --remote, still returns remote_plan with accurate config & database_name
    const planRes = await runCli([
      'db',
      'query',
      '--dir',
      repoDir,
      '--env',
      'production',
      '--sql',
      'SELECT 1',
      '--json',
    ])
    expect(planRes.exitCode).toBe(EXIT_CODES.OK)
    const planData = JSON.parse(planRes.stdout).data as {
      mode: string
      executed: boolean
      database_name: string
      config_path: string
      command: string[]
    }
    expect(planData.mode).toBe('remote_plan')
    expect(planData.executed).toBe(false)
    expect(planData.database_name).toBe('demo-prod-db')
    expect(planData.config_path).toBe('worker/wrangler.jsonc')
    expect(planData.command).not.toContain('--env')
  })

  it('rejects retired v1 commands with actionable v2 hints, stops silent positional misbinding, and aliases --project to --project', async () => {
    // 1. Retired `growth seo performance --project shopguard` MUST fail loudly (never silently query project_id="performance")
    const seoPerf = await runCli([
      'growth',
      'seo',
      'performance',
      '--project',
      'shopguard',
      '--env',
      'production',
      '--json',
    ])
    expect(seoPerf.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    const seoPerfBody = JSON.parse(seoPerf.stdout)
    expect(seoPerfBody.error.code).toBe('UNKNOWN_COMMAND')
    expect(seoPerfBody.error.hint).toContain('aisaaskit growth seo --project <id>')

    // 2. Other retired v1 commands return exact v2 migration hints
    const retiredCases: Array<[string[], string]> = [
      [['growth', 'overview', '--project', 'shopguard', '--json'], 'growth diagnose'],
      [['growth', 'revenue', '--project', 'shopguard', '--json'], 'growth economics'],
      [['growth', 'mcp', '--project', 'shopguard', '--json'], 'growth breakdown --project <id> --by mcp'],
      [['obs', 'loops', '--json'], 'patrol loops --summary'],
    ]
    for (const [argv, expectedHint] of retiredCases) {
      const r = await runCli(argv)
      expect(r.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const b = JSON.parse(r.stdout)
      expect(b.error.code).toBe('UNKNOWN_COMMAND')
      expect(b.error.hint).toContain(expectedHint)
    }

    // 3. Unexpected positional alongside explicit --project fails with INVALID_ARGS
    const extraPos = await runCli([
      'growth',
      'seo',
      'unexpected_token',
      '--project',
      'shopguard',
      '--env',
      'production',
      '--url',
      'https://cp.test',
      '--token',
      'tok-test',
      '--json',
    ])
    expect(extraPos.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(extraPos.stdout).error.code).toBe('INVALID_ARGS')

    // 4. --project is normalized to --project seamlessly on growth commands
    let requestedPath = ''
    const server: Server = createServer((req, res) => {
      requestedPath = req.url ?? ''
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ project_id: 'shopguard', steps: [] }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    try {
      const funnelRes = await runCli([
        'growth',
        'funnel',
        '--project',
        'shopguard',
        '--env',
        'production',
        '--url',
        `http://127.0.0.1:${port}`,
        '--token',
        'test-token',
        '--json',
      ])
      expect(funnelRes.exitCode).toBe(EXIT_CODES.OK)
      expect(requestedPath).toContain('/v1/projects/shopguard/environments/production/funnel')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
