import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { parseWranglerDeploymentsOutput } from '../services/project/deploy/index.js'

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

async function initSampleApp(name = 'Remote Releases Demo'): Promise<string> {
  const root = makeTempDir('aisaas-v0214-releases-')
  const appDir = join(root, 'sample-app')
  const res = await runCli(['project', 'init', name, '--template', 'tool-first', '--dir', appDir, '--json'])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

function makeMockWrangler(scriptBody: string): string {
  const binDir = makeTempDir('aisaas-v0214-wrangler-')
  const binPath = join(binDir, 'mock-wrangler.sh')
  writeFileSync(binPath, `#!/usr/bin/env bash\n${scriptBody}\n`, { mode: 0o755 })
  chmodSync(binPath, 0o755)
  return binPath
}

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

describe('v0.2.14: deploy releases --remote', () => {
  it('registers --remote and --limit flags in deploy.releases schema and documents --remote in --help output', async () => {
    const schemaRes = await runCli(['schema', 'project deploy', 'releases', '--json'])
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const spec = JSON.parse(schemaRes.stdout).data.command as {
      id: string
      inputSchema: {
        properties: Record<string, { type?: string; default?: unknown; minimum?: number; description?: string }>
      }
      examples: string[]
    }
    expect(spec.id).toBe('project.deploy.releases')
    expect(spec.inputSchema.properties.remote).toMatchObject({
      type: 'boolean',
      default: false,
    })
    expect(spec.inputSchema.properties.limit).toMatchObject({
      type: 'number',
      minimum: 1,
    })
    expect(spec.examples.some((ex) => ex.includes('--remote'))).toBe(true)

    const helpRes = await runCli(['project', 'deploy', 'releases', '--help'])
    expect(helpRes.exitCode).toBe(EXIT_CODES.OK)
    expect(helpRes.stdout).toContain('--remote')
    expect(helpRes.stdout).toContain('--limit')
    expect(helpRes.stdout).toContain('aisaaskit project deploy releases --env sandbox --remote --json')
  })

  it('keeps non-remote deploy releases 100% backward-compatible without invoking Wrangler', async () => {
    const appDir = await initSampleApp()
    mkdirSync(join(appDir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(
      join(appDir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([
        {
          release_id: 'rel-sandbox-001',
          project_id: 'remote-releases-demo',
          env: 'sandbox',
          commit_sha: '1234567',
          artifact_digest: 'sha256:aaa',
          provider_version_id: '11111111-aaaa-4bbb-8ccc-111111111111',
          deployed_at: '2026-12-20T01:00:00.000Z',
        },
      ]),
      'utf8',
    )

    const explodingWrangler = makeMockWrangler('echo "wrangler should not be called" >&2; exit 99')
    await withEnv({ AISAAS_WRANGLER_BIN: explodingWrangler }, async () => {
      const res = await runCli(['project', 'deploy', 'releases', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as Record<string, unknown>
      expect(data.source).toBe('local')
      expect(data.env).toBe('sandbox')
      expect(data.count).toBe(1)
      expect(data.total).toBe(1)
      expect(data.remote).toBeUndefined()
      expect(data.remote_deployments).toBeUndefined()
    })
  })

  it('parses Wrangler JSON deployments, enforces --limit, defaults --env to sandbox, and detects in_sync vs drift', async () => {
    const appDir = await initSampleApp()
    const argLog = join(makeTempDir('aisaas-v0214-args-'), 'args.txt')

    const mockDeployments = [
      {
        id: 'dep-001',
        source: 'wrangler',
        strategy: 'percentage',
        author_email: 'alice@example.com',
        created_on: '2026-12-18T10:00:00.000Z',
        versions: [{ version_id: '11111111-aaaa-4bbb-8ccc-111111111111', percentage: 100 }],
      },
      {
        id: 'dep-002',
        source: 'wrangler',
        strategy: 'percentage',
        author_email: 'bob@example.com',
        created_on: '2026-12-19T12:00:00.000Z',
        versions: [{ version_id: '22222222-aaaa-4bbb-8ccc-222222222222', percentage: 100 }],
      },
      {
        id: 'dep-003',
        source: 'wrangler',
        strategy: 'percentage',
        author_email: 'carol@example.com',
        created_on: '2026-12-20T15:30:00.000Z',
        versions: [
          { version_id: '22222222-aaaa-4bbb-8ccc-222222222222', percentage: 20 },
          { version_id: '33333333-aaaa-4bbb-8ccc-333333333333', percentage: 80 },
        ],
      },
    ]

    const mockWrangler = makeMockWrangler(`
if [ "\${CI:-}" != "true" ] || [ "\${WRANGLER_HIDE_BANNER:-}" != "true" ]; then
  echo "Missing CI=true or WRANGLER_HIDE_BANNER=true" >&2
  exit 3
fi
echo "$*" > "${argLog}"
cat <<'EOF'
${JSON.stringify(mockDeployments)}
EOF
`)

    // 1. Local release matches latest remote version -> in_sync: true, drift_detected: false
    mkdirSync(join(appDir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(
      join(appDir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([
        {
          release_id: 'rel-sandbox-sync',
          project_id: 'remote-releases-demo',
          env: 'sandbox',
          commit_sha: 'abcdef1',
          artifact_digest: 'sha256:sync',
          provider_version_id: '33333333-aaaa-4bbb-8ccc-333333333333',
          deployed_at: '2026-12-20T15:31:00.000Z',
        },
      ]),
      'utf8',
    )

    await withEnv({ AISAAS_WRANGLER_BIN: mockWrangler }, async () => {
      // Omit --env to verify default is sandbox; pass --limit 2 to verify truncation
      const syncRes = await runCli([
        'project', 'deploy',
        'releases',
        '--remote',
        '--limit',
        '2',
        '--dir',
        appDir,
        '--json',
      ])
      expect(syncRes.exitCode).toBe(EXIT_CODES.OK)
      const syncEnv = JSON.parse(syncRes.stdout) as {
        verdict: string
        data: {
          env: string
          worker_name: string
          remote: boolean
          remote_total: number
          remote_count: number
          latest_remote_version_id: string
          latest_local_release: { release_id: string; provider_version_id: string } | null
          in_sync: boolean | null
          drift_detected: boolean
          remote_deployments: Array<{
            id: string
            version_id: string | null
            created_on: string | null
            author: string | null
            source: string | null
            active: boolean
          }>
        }
      }

      expect(syncEnv.verdict).toBe('passed')
      expect(syncEnv.data.env).toBe('sandbox')
      expect(syncEnv.data.worker_name).toBe('remote-releases-demo-sandbox')
      expect(syncEnv.data.remote).toBe(true)
      expect(syncEnv.data.remote_total).toBe(3)
      expect(syncEnv.data.remote_count).toBe(2)
      expect(syncEnv.data.latest_remote_version_id).toBe('33333333-aaaa-4bbb-8ccc-333333333333')
      expect(syncEnv.data.latest_local_release?.release_id).toBe('rel-sandbox-sync')
      expect(syncEnv.data.in_sync).toBe(true)
      expect(syncEnv.data.drift_detected).toBe(false)
      expect(syncEnv.data.remote_deployments).toEqual([
        {
          id: 'dep-003',
          version_id: '33333333-aaaa-4bbb-8ccc-333333333333',
          created_on: '2026-12-20T15:30:00.000Z',
          author: 'carol@example.com',
          source: 'wrangler',
          active: true,
          recorded: true,
          matched_release_id: 'rel-sandbox-sync',
        },
        {
          id: 'dep-002',
          version_id: '22222222-aaaa-4bbb-8ccc-222222222222',
          created_on: '2026-12-19T12:00:00.000Z',
          author: 'bob@example.com',
          source: 'wrangler',
          active: false,
          recorded: false,
          matched_release_id: null,
        },
      ])

      // 2. Local release points to older version -> in_sync: false, drift_detected: true
      writeFileSync(
        join(appDir, '.aisaas', 'state', 'releases.json'),
        JSON.stringify([
          {
            release_id: 'rel-sandbox-stale',
            project_id: 'remote-releases-demo',
            env: 'sandbox',
            commit_sha: '1111111',
            artifact_digest: 'sha256:old',
            provider_version_id: '11111111-aaaa-4bbb-8ccc-111111111111',
            deployed_at: '2026-12-18T10:05:00.000Z',
          },
        ]),
        'utf8',
      )

      const driftRes = await runCli([
        'project', 'deploy',
        'releases',
        '--env',
        'sandbox',
        '--remote',
        '--dir',
        appDir,
        '--json',
      ])
      expect(driftRes.exitCode).toBe(EXIT_CODES.OK)
      const driftEnv = JSON.parse(driftRes.stdout) as {
        verdict: string
        notices: string[]
        data: {
          in_sync: boolean | null
          drift_detected: boolean
          latest_remote_version_id: string
          latest_local_release: { release_id: string } | null
        }
      }
      expect(driftEnv.verdict).toBe('inconclusive')
      expect(driftEnv.data.in_sync).toBe(false)
      expect(driftEnv.data.drift_detected).toBe(true)
      expect(driftEnv.data.latest_remote_version_id).toBe('33333333-aaaa-4bbb-8ccc-333333333333')
      expect(driftEnv.data.latest_local_release?.release_id).toBe('rel-sandbox-stale')
      expect(driftEnv.notices.some((n) => n.includes('Drift detected'))).toBe(true)

      // 3. Local release lacks provider_version_id -> in_sync: null, drift_detected: false
      writeFileSync(
        join(appDir, '.aisaas', 'state', 'releases.json'),
        JSON.stringify([
          {
            release_id: 'rel-sandbox-legacy',
            project_id: 'remote-releases-demo',
            env: 'sandbox',
            commit_sha: '9999999',
            artifact_digest: 'sha256:legacy',
            deployed_at: '2026-12-20T15:31:00.000Z',
          },
        ]),
        'utf8',
      )
      const unknownRes = await runCli([
        'project', 'deploy',
        'releases',
        '--env',
        'sandbox',
        '--remote',
        '--dir',
        appDir,
        '--json',
      ])
      expect(unknownRes.exitCode).toBe(EXIT_CODES.OK)
      const unknownData = JSON.parse(unknownRes.stdout).data as {
        in_sync: boolean | null
        drift_detected: boolean
      }
      expect(unknownData.in_sync).toBeNull()
      expect(unknownData.drift_detected).toBe(false)
    })
  })

  it('reconciles against Dashboard ledger when --url is provided and local releases.json is absent', async () => {
    const appDir = await initSampleApp('Dash Reconcile')
    const server = createServer((req, res) => {
      if (req.url?.includes('/releases')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            releases: [
              {
                release_id: 'rel-prod-dash01',
                project_id: 'dash-reconcile',
                env: 'production',
                commit_sha: 'abcdef0',
                artifact_digest: 'sha256:dash',
                provider_version_id: 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb',
                deployed_at: '2026-12-21T08:00:00.000Z',
              },
            ],
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as { port: number }).port
    const dashUrl = `http://127.0.0.1:${port}`

    const mockWrangler = makeMockWrangler(`
cat <<'EOF'
[{"id":"dep-prod-1","created_on":"2026-12-21T08:00:00.000Z","author_email":"ops@example.com","source":"wrangler","versions":[{"version_id":"aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb","percentage":100}]}]
EOF
`)

    try {
      await withEnv({ AISAAS_WRANGLER_BIN: mockWrangler }, async () => {
        const res = await runCli([
          'project', 'deploy',
          'releases',
          '--env',
          'production',
          '--project',
          'dash-reconcile',
          '--url',
          dashUrl,
          '--token',
          'tok-123',
          '--remote',
          '--dir',
          appDir,
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const data = JSON.parse(res.stdout).data as {
          worker_name: string
          latest_remote_version_id: string
          latest_local_release: unknown
          latest_dashboard_release: { release_id: string } | null
          in_sync: boolean | null
          drift_detected: boolean
        }
        expect(data.worker_name).toBe('dash-reconcile-production')
        expect(data.latest_remote_version_id).toBe('aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb')
        expect(data.latest_local_release).toBeNull()
        expect(data.latest_dashboard_release?.release_id).toBe('rel-prod-dash01')
        expect(data.in_sync).toBe(true)
        expect(data.drift_detected).toBe(false)
      })
    } finally {
      server.close()
    }
  })

  it('falls back cleanly to text/table parsing when Wrangler rejects --json or emits text/table output', async () => {
    // 1. Direct unit tests for all Wrangler text/table formats
    const v4Blocks = parseWranglerDeploymentsOutput(`
Created:     2026-12-19T08:15:00.000Z
Author:      alice@example.com
Source:      Upload
Message:     -
Version(s):  (100%) 11111111-aaaa-4bbb-8ccc-111111111111
                 Created:  2026-12-19T08:14:55.000Z
                     Tag:  -
                 Message:  -

Created:     2026-12-20T10:30:00.000Z
Author:      bob@example.com
Source:      Upload
Message:     fix login
Version(s):  (100%) 22222222-aaaa-4bbb-8ccc-222222222222
`)
    expect(v4Blocks.format).toBe('text')
    expect(v4Blocks.deployments).toEqual([
      {
        id: '22222222-aaaa-4bbb-8ccc-222222222222',
        version_id: '22222222-aaaa-4bbb-8ccc-222222222222',
        created_on: '2026-12-20T10:30:00.000Z',
        author: 'bob@example.com',
        source: 'Upload',
        active: true,
      },
      {
        id: '11111111-aaaa-4bbb-8ccc-111111111111',
        version_id: '11111111-aaaa-4bbb-8ccc-111111111111',
        created_on: '2026-12-19T08:15:00.000Z',
        author: 'alice@example.com',
        source: 'Upload',
        active: false,
      },
    ])

    const legacyBlocks = parseWranglerDeploymentsOutput(`
Deployment ID: 11111111-aaaa-4bbb-8ccc-111111111111
Created on:    2026-12-19T08:15:00.000Z
Author:        alice@example.com
Source:        Upload from Wrangler

Deployment ID: 22222222-aaaa-4bbb-8ccc-222222222222
Created on:    2026-12-20T10:30:00.000Z
Author:        bob@example.com
Source:        Upload from Wrangler
🟢 Active
`)
    expect(legacyBlocks.format).toBe('text')
    expect(legacyBlocks.deployments[0]).toMatchObject({
      id: '22222222-aaaa-4bbb-8ccc-222222222222',
      version_id: '22222222-aaaa-4bbb-8ccc-222222222222',
      author: 'bob@example.com',
      active: true,
    })
    expect(legacyBlocks.deployments[1]?.active).toBe(false)

    const tableOutput = parseWranglerDeploymentsOutput(`
┌──────────┬──────────────────────────────────────┬──────────────────────────┬───────────────────┬──────────┬────────┐
│ ID       │ Version ID                           │ Created On               │ Author            │ Source   │ Active │
├──────────┼──────────────────────────────────────┼──────────────────────────┼───────────────────┼──────────┼────────┤
│ dep-new  │ 44444444-aaaa-4bbb-8ccc-444444444444 │ 2026-12-21T09:00:00.000Z │ dev@example.com   │ wrangler │ true   │
│ dep-old  │ 33333333-aaaa-4bbb-8ccc-333333333333 │ 2026-12-20T09:00:00.000Z │ alice@example.com │ wrangler │ false  │
└──────────┴──────────────────────────────────────┴──────────────────────────┴───────────────────┴──────────┴────────┘
`)
    expect(tableOutput.format).toBe('text')
    expect(tableOutput.deployments).toEqual([
      {
        id: 'dep-new',
        version_id: '44444444-aaaa-4bbb-8ccc-444444444444',
        created_on: '2026-12-21T09:00:00.000Z',
        author: 'dev@example.com',
        source: 'wrangler',
        active: true,
      },
      {
        id: 'dep-old',
        version_id: '33333333-aaaa-4bbb-8ccc-333333333333',
        created_on: '2026-12-20T09:00:00.000Z',
        author: 'alice@example.com',
        source: 'wrangler',
        active: false,
      },
    ])

    // 2. End-to-end CLI fallback when Wrangler rejects --json and falls back to text + OAuth retry
    const appDir = await initSampleApp('Text Fallback App')
    const homeWithOAuth = makeTempDir('aisaas-v0214-oauth-')
    mkdirSync(join(homeWithOAuth, '.wrangler', 'config'), { recursive: true })
    writeFileSync(join(homeWithOAuth, '.wrangler', 'config', 'default.toml'), 'oauth_token = "ok"\n', 'utf8')

    const mockWrangler = makeMockWrangler(`
if [ -n "\${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "Authentication error [code: 10000]: Unable to authenticate request" >&2
  exit 1
fi
for arg in "$@"; do
  if [ "$arg" = "--json" ]; then
    echo "Unknown argument: json" >&2
    exit 1
  fi
done
cat <<'EOF'
Created:     2026-12-19T08:15:00.000Z
Author:      alice@example.com
Source:      Upload
Version(s):  (100%) 11111111-aaaa-4bbb-8ccc-111111111111

Created:     2026-12-20T10:30:00.000Z
Author:      bob@example.com
Source:      Upload
Version(s):  (100%) 22222222-aaaa-4bbb-8ccc-222222222222
EOF
`)

    await withEnv(
      {
        AISAAS_WRANGLER_BIN: mockWrangler,
        CLOUDFLARE_API_TOKEN: 'stale-scoped-token',
        HOME: homeWithOAuth,
      },
      async () => {
        const res = await runCli([
          'project', 'deploy',
          'releases',
          '--env',
          'sandbox',
          '--remote',
          '--dir',
          appDir,
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout) as {
          notices: string[]
          data: {
            output_format: string
            retried_without_api_token: boolean
            remote_count: number
            latest_remote_version_id: string
            in_sync: boolean | null
            drift_detected: boolean
          }
        }
        expect(env.data.output_format).toBe('text')
        expect(env.data.retried_without_api_token).toBe(true)
        expect(env.data.remote_count).toBe(2)
        expect(env.data.latest_remote_version_id).toBe('22222222-aaaa-4bbb-8ccc-222222222222')
        // No local release recorded -> untracked remote deployment drift
        expect(env.data.in_sync).toBe(false)
        expect(env.data.drift_detected).toBe(true)
        expect(env.notices.some((n) => n.includes('CLOUDFLARE_API_TOKEN'))).toBe(true)
      },
    )
  })

  it('resolves worker_name from wrangler.toml and omits --env when --env local is passed', async () => {
    const dir = makeTempDir('aisaas-v0214-toml-')
    writeFileSync(
      join(dir, 'wrangler.toml'),
      `name = "toml-worker"\n\n[env.production]\nname = "toml-worker-prod"\n`,
      'utf8',
    )
    const argsFile = join(dir, 'seen-args.txt')
    const mockWrangler = makeMockWrangler(`
echo "$*" > "${argsFile}"
echo '[]'
`)

    await withEnv({ AISAAS_WRANGLER_BIN: mockWrangler }, async () => {
      const localRes = await runCli(['project', 'deploy', 'releases', '--env', 'local', '--remote', '--dir', dir, '--json'])
      expect(localRes.exitCode).toBe(EXIT_CODES.OK)
      const localData = JSON.parse(localRes.stdout).data as {
        env: string
        worker_name: string
        remote_count: number
        in_sync: boolean | null
        drift_detected: boolean
        executed_command: string
      }
      expect(localData.env).toBe('local')
      expect(localData.worker_name).toBe('toml-worker')
      expect(localData.remote_count).toBe(0)
      expect(localData.in_sync).toBeNull()
      expect(localData.drift_detected).toBe(false)
      expect(localData.executed_command).not.toContain('--env')

      const prodRes = await runCli(['project', 'deploy', 'releases', '--env', 'production', '--remote', '--dir', dir, '--json'])
      expect(prodRes.exitCode).toBe(EXIT_CODES.OK)
      const prodData = JSON.parse(prodRes.stdout).data as {
        worker_name: string
        executed_command: string
      }
      expect(prodData.worker_name).toBe('toml-worker-prod')
      expect(prodData.executed_command).toContain('--env production')
    })
  })

  it('returns structured WRANGLER_DEPLOYMENTS_LIST_FAILED error envelope on Wrangler failure without crashing', async () => {
    const appDir = await initSampleApp('Failing Remote')
    const emptyHome = makeTempDir('aisaas-v0214-no-oauth-')
    const failWrangler = makeMockWrangler(`
echo "Authentication error [code: 10000]: Invalid API token" >&2
exit 1
`)

    await withEnv(
      {
        AISAAS_WRANGLER_BIN: failWrangler,
        CLOUDFLARE_API_TOKEN: 'invalid-token',
        HOME: emptyHome,
      },
      async () => {
        const res = await runCli([
          'project', 'deploy',
          'releases',
          '--env',
          'production',
          '--remote',
          '--dir',
          appDir,
          '--json',
        ])
        expect(res.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
        const env = JSON.parse(res.stdout) as {
          ok: boolean
          error: {
            code: string
            category: string
            retryable: boolean
            hint?: string
            reason: string
            exit_code: number
          }
          data?: {
            env: string
            worker_name: string | null
            auth_failure: boolean
            exit_status: number | null
          }
        }
        expect(env.ok).toBe(false)
        expect(env.error.code).toBe('WRANGLER_DEPLOYMENTS_LIST_FAILED')
        expect(env.error.category).toBe('remote')
        expect(env.error.retryable).toBe(true)
        expect(env.error.exit_code).toBe(EXIT_CODES.EXECUTION_FAILED)
        expect(env.error.hint).toContain('wrangler login')
        expect(env.data).toMatchObject({
          env: 'production',
          worker_name: 'failing-remote-production',
          auth_failure: true,
          exit_status: 1,
        })
      },
    )
  })
})
