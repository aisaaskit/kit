import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []
const originalHome = process.env.HOME

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  process.env.HOME = originalHome
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

async function initSampleApp(): Promise<string> {
  const root = makeTempDir('aisaas-dx-app-')
  const appDir = join(root, 'dx-demo')
  const res = await runCli([
    'project',
    'init',
    'DX Demo',
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

describe('Section 4.2 DX CLI commands (all 19 built-in commands)', () => {
  it('schema --all registers all 19 new commands with 0 collisions and passes qa sdk-audit', async () => {
    const allRes = await runCli(['schema', '--all', '--json'])
    expect(allRes.exitCode).toBe(EXIT_CODES.OK)
    const parsed = CliEnvelopeSchema.parse(JSON.parse(allRes.stdout))
    const data = parsed.data as {
      commands: Array<{ id: string; path: string[] }>
    }

    const ids = data.commands.map((c) => c.id)
    const paths = data.commands.map((c) => c.path.join(' '))
    expect(new Set(ids).size).toBe(ids.length)
    expect(new Set(paths).size).toBe(paths.length)

    const expectedNewIds = [
      'base.config',
      'base.update',
      'skill.install',
      'project.add',
      'project.dev',
      'project.build',
      'project.logs',
      'project.db.generate',
      'project.db.query',
      'project.db.seed',
      'project.db.backup',
      'project.env.set',
      'project.env.secrets',
      'project.env.diff',
      'project.deploy.status',
      'project.deploy.releases',
      'growth.economics',
      'ops.ticket.create',
      'ops.ticket.show',
    ]
    for (const id of expectedNewIds) {
      expect(ids).toContain(id)
    }
    expect(ids).toContain('skill.sync')
    expect(ids).not.toContain('app.gen')
    expect(ids).not.toContain('env.sync')

    const auditRes = await runCli(['doctor', '--scope', 'contract', '--json'])
    expect(auditRes.exitCode).toBe(EXIT_CODES.OK)
  })

  it('base.config reads/writes ~/.config/aisaas/preferences.json with mode 0600 and masks sensitive keys', async () => {
    const fakeHome = makeTempDir('aisaas-config-home-')
    process.env.HOME = fakeHome

    // Dry-run does not create file
    const dryRes = await runCli([
      'config',
      '--action',
      'set',
      '--key',
      'default_env',
      '--value',
      'sandbox',
      '--dry-run',
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const configPath = join(fakeHome, '.config', 'aisaas', 'preferences.json')
    expect(existsSync(configPath)).toBe(false)

    // Set normal key + sensitive key
    const setNormal = await runCli([
      'config',
      '--action',
      'set',
      '--key',
      'default_env',
      '--value',
      'sandbox',
      '--json',
    ])
    expect(setNormal.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(configPath)).toBe(true)
    expect(statSync(configPath).mode & 0o777).toBe(0o600)

    const rawSecret = 'super-secret-token-value-999'
    const setSecret = await runCli([
      'config',
      '--action',
      'set',
      '--key',
      'api_token',
      '--value',
      rawSecret,
      '--json',
    ])
    expect(setSecret.exitCode).toBe(EXIT_CODES.OK)
    expect(setSecret.stdout).not.toContain(rawSecret)
    const setSecretData = JSON.parse(setSecret.stdout).data as { masked: boolean; value: string }
    expect(setSecretData.masked).toBe(true)
    expect(setSecretData.value).toBe('***REDACTED***')

    // Get sensitive key is masked
    const getSecret = await runCli(['config', '--action', 'get', '--key', 'api_token', '--json'])
    expect(getSecret.exitCode).toBe(EXIT_CODES.OK)
    expect(getSecret.stdout).not.toContain(rawSecret)
    expect((JSON.parse(getSecret.stdout).data as { value: string; masked: boolean })).toMatchObject({
      value: '***REDACTED***',
      masked: true,
    })

    // List masks sensitive keys and exposes non-sensitive keys
    const listRes = await runCli(['config', '--json'])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    expect(listRes.stdout).not.toContain(rawSecret)
    const listData = JSON.parse(listRes.stdout).data as { config: Record<string, string> }
    expect(listData.config.default_env).toBe('sandbox')
    expect(listData.config.api_token).toBe('***REDACTED***')
  })

  it('base.self-update reports structured read-only upgrade plan and blocks --apply on dirty tree', async () => {
    const checkRes = await runCli(['update', '--json'])
    expect(checkRes.exitCode).toBe(EXIT_CODES.OK)
    const checkData = JSON.parse(checkRes.stdout).data as {
      current_version: string
      applied: boolean
      plan: string[]
    }
    expect(checkData.current_version).toBeTruthy()
    expect(checkData.applied).toBe(false)
    expect(checkData.plan.length).toBeGreaterThan(0)

    const repoDir = makeTempDir('aisaas-upgrade-dirty-')
    execSync('git init -q && git config user.email test@example.com && git config user.name Test', {
      cwd: repoDir,
    })
    writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8')
    execSync('git add README.md && git commit -q -m init', { cwd: repoDir })
    writeFileSync(join(repoDir, 'README.md'), 'dirty\n', 'utf8')

    const dirtyApply = await runCli(['update', '--apply', '--dir', repoDir, '--json'])
    expect(dirtyApply.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(dirtyApply.stdout).error.code).toBe('DIRTY_WORKTREE')

    const nonGit = makeTempDir('aisaas-upgrade-nongit-')
    const nonGitApply = await runCli(['update', '--apply', '--dir', nonGit, '--json'])
    expect(nonGitApply.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
  })

  it('skill.install supports --target, comma-separated agents, custom --source, unchanged reporting, conflict exit 9, --force, and aisaas.lock sync', async () => {
    const dir = makeTempDir('aisaas-skill-install-')
    const extraSource = makeTempDir('aisaas-extra-skills-')
    mkdirSync(join(extraSource, 'custom-ops'), { recursive: true })
    writeFileSync(
      join(extraSource, 'custom-ops', 'manifest.yaml'),
      'id: custom-ops\nversion: 1.0.0\nlayer: L2\nkind: specialist\n',
      'utf8',
    )
    writeFileSync(
      join(extraSource, 'custom-ops', 'SKILL.md'),
      '---\nname: custom-ops\ndescription: Custom workspace skill\n---\n# Custom Ops\n',
      'utf8',
    )

    const dryRes = await runCli([
      'skill',
      'install',
      '--target',
      'codex',
      '--source',
      extraSource,
      '--dir',
      dir,
      '--dry-run',
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryData = JSON.parse(dryRes.stdout).data as {
      dry_run: boolean
      installed_count: number
      discovered_count: number
    }
    expect(dryData.dry_run).toBe(true)
    expect(dryData.installed_count).toBeGreaterThan(9)
    expect(existsSync(join(dir, '.codex', 'skills'))).toBe(false)

    // Real install across comma-separated agents + extra --source
    const install1 = await runCli([
      'skill',
      'install',
      '--agent',
      'codex,claude',
      '--source',
      extraSource,
      '--dir',
      dir,
      '--json',
    ])
    expect(install1.exitCode).toBe(EXIT_CODES.OK)
    const install1Data = JSON.parse(install1.stdout).data as {
      installed_count: number
      unchanged_count: number
    }
    expect(install1Data.installed_count).toBeGreaterThan(0)
    expect(install1Data.unchanged_count).toBe(0)
    expect(existsSync(join(dir, '.codex', 'skills', 'aisaaskit-dev', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(dir, '.claude', 'skills', 'custom-ops', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(dir, 'aisaas.lock'))).toBe(true)

    // Re-install reports unchanged
    const install2 = await runCli([
      'skill',
      'install',
      '--target',
      'codex,claude',
      '--source',
      extraSource,
      '--dir',
      dir,
      '--json',
    ])
    expect(install2.exitCode).toBe(EXIT_CODES.OK)
    const install2Data = JSON.parse(install2.stdout).data as {
      installed_count: number
      unchanged_count: number
    }
    expect(install2Data.installed_count).toBe(0)
    expect(install2Data.unchanged_count).toBe(install1Data.installed_count)

    // Custom directory target path works via --target
    const customOut = await runCli([
      'skill',
      'install',
      '--target',
      'custom-out/skills',
      '--dir',
      dir,
      '--json',
    ])
    expect(customOut.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(dir, 'custom-out', 'skills', 'aisaaskit-dev', 'SKILL.md'))).toBe(true)

    // Locally modified skill triggers SKILL_SETUP_CONFLICT (exit 9) without --force, and overwrites with --force
    writeFileSync(join(dir, '.codex', 'skills', 'aisaaskit-dev', 'SKILL.md'), '# Custom\n', 'utf8')
    const conflictRes = await runCli(['skill', 'install', '--target', 'codex', '--dir', dir, '--json'])
    expect(conflictRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
    expect(JSON.parse(conflictRes.stdout).error.code).toBe('SKILL_SETUP_CONFLICT')

    const forcedRes = await runCli([
      'skill',
      'install',
      '--target',
      'codex',
      '--dir',
      dir,
      '--force',
      '--json',
    ])
    expect(forcedRes.exitCode).toBe(EXIT_CODES.OK)
    expect((JSON.parse(forcedRes.stdout).data as { installed_count: number }).installed_count).toBe(1)
  })

  it('app.add, app.dev, app.build, and app.graph.export operate on initialized projects', async () => {
    const appDir = await initSampleApp()

    // tool-first enables auth & billing out of the box; test adding mcp-server + ai
    expect(readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')).toContain("'billing'")

    // app add --dry-run
    const addDry = await runCli(['project', 'add', 'mcp-server', '--dir', appDir, '--dry-run', '--json'])
    expect(addDry.exitCode).toBe(EXIT_CODES.OK)
    expect(readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')).not.toContain('mcp-server')

    // app add real
    const addReal = await runCli(['project', 'add', 'mcp-server', '--dir', appDir, '--json'])
    expect(addReal.exitCode).toBe(EXIT_CODES.OK)
    const addData = JSON.parse(addReal.stdout).data as {
      capabilities: string[]
      modified_files: string[]
    }
    expect(addData.capabilities).toContain('mcp-server')
    expect(addData.modified_files).toEqual(
      expect.arrayContaining(['aisaas.config.ts', '.aisaas/profile.yaml']),
    )
    expect(readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')).toContain("'mcp-server'")
    expect(readFileSync(join(appDir, '.aisaas', 'profile.yaml'), 'utf8')).toContain('mcp-server')

    // app add second capability via --capability flag
    const addAi = await runCli([
      'project',
      'add',
      '--capability',
      'ai',
      '--dir',
      appDir,
      '--json',
    ])
    expect(addAi.exitCode).toBe(EXIT_CODES.OK)
    expect((JSON.parse(addAi.stdout).data as { capabilities: string[] }).capabilities).toEqual(
      expect.arrayContaining(['billing', 'mcp-server', 'ai']),
    )

    // app dev --dry-run & --non-interactive
    const devRes = await runCli([
      'project',
      'dev',
      '--dir',
      appDir,
      '--non-interactive',
      '--json',
    ])
    expect(devRes.exitCode).toBe(EXIT_CODES.OK)
    const devData = JSON.parse(devRes.stdout).data as {
      script_command: string
      port: number
      spawned: boolean
    }
    expect(devData.script_command).toBe('node scripts/dev.mjs')
    expect(devData.port).toBe(4321)
    expect(devData.spawned).toBe(false)

    // app build --dry-run and real build with deterministic dist digest
    const buildDir = makeTempDir('aisaas-build-test-')
    writeFileSync(
      join(buildDir, 'package.json'),
      JSON.stringify({
        name: 'build-fixture',
        scripts: {
          build:
            'node -e "const fs=require(\'node:fs\');fs.mkdirSync(\'dist\',{recursive:true});fs.writeFileSync(\'dist/index.html\',\'<h1>built</h1>\')"',
        },
      }),
      'utf8',
    )
    const buildDry = await runCli(['project', 'build', '--dir', buildDir, '--dry-run', '--json'])
    expect(buildDry.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(buildDir, 'dist'))).toBe(false)

    const buildReal = await runCli(['project', 'build', '--dir', buildDir, '--json'])
    expect(buildReal.exitCode).toBe(EXIT_CODES.OK)
    const buildData = JSON.parse(buildReal.stdout).data as {
      built: boolean
      dist: { exists: boolean; file_count: number; digest: string }
    }
    expect(buildData.built).toBe(true)
    expect(buildData.dist.exists).toBe(true)
    expect(buildData.dist.file_count).toBe(1)
    expect(buildData.dist.digest).toMatch(/^[a-f0-9]{64}$/)

    // app graph export refreshes .aisaas/graph.json
    const exportRes = await runCli(['project', 'graph', 'export', '--dir', appDir, '--json'])
    expect(exportRes.exitCode).toBe(EXIT_CODES.OK)
    const exportData = JSON.parse(exportRes.stdout).data as {
      output_path: string
      graph: { graph_digest: string }
    }
    expect(exportData.output_path).toContain('.aisaas/graph.json')
    expect(exportData.graph.graph_digest).toMatch(/^[a-f0-9]{64}$/)
  })

  it('db.generate, db.seed, db.query (strictly read-only!), and db.backup work end-to-end with SQLite', async () => {
    const appDir = await initSampleApp()

    // db generate --dry-run and real
    const genDry = await runCli(['project', 'db', 'generate',
      '--name',
      'add users index',
      '--dir',
      appDir,
      '--dry-run',
      '--json',
    ])
    expect(genDry.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(appDir, 'database', 'migrations', '0006_add_users_index.sql'))).toBe(
      false,
    )

    const genReal = await runCli(['project', 'db', 'generate',
      '--name',
      'add users index',
      '--dir',
      appDir,
      '--json',
    ])
    expect(genReal.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(join(appDir, 'database', 'migrations', '0006_add_users_index.sql'))).toBe(
      true,
    )

    // Write seed SQL
    writeFileSync(
      join(appDir, 'database', 'seed.sql'),
      `CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
DELETE FROM items;
INSERT INTO items (id, label) VALUES (1, 'alpha'), (2, 'beta');
`,
      'utf8',
    )

    // Production seed blocked without --yes
    const prodSeedBlocked = await runCli(['project', 'db', 'seed',
      '--env',
      'production',
      '--dir',
      appDir,
      '--json',
    ])
    expect(prodSeedBlocked.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(prodSeedBlocked.stdout).error.code).toBe('PRODUCTION_SEED_BLOCKED')

    // Local seed executes real SQLite statements
    const localSeed = await runCli(['project', 'db', 'seed', '--dir', appDir, '--json'])
    expect(localSeed.exitCode).toBe(EXIT_CODES.OK)
    const seedData = JSON.parse(localSeed.stdout).data as { executed: boolean; db_path: string }
    expect(seedData.executed).toBe(true)
    expect(existsSync(seedData.db_path)).toBe(true)

    // Read-only SELECT succeeds
    const selectRes = await runCli(['project', 'db', 'query',
      '--sql',
      'SELECT id, label FROM items ORDER BY id',
      '--dir',
      appDir,
      '--json',
    ])
    expect(selectRes.exitCode).toBe(EXIT_CODES.OK)
    const selectData = JSON.parse(selectRes.stdout).data as {
      row_count: number
      rows: Array<{ id: number; label: string }>
    }
    expect(selectData.row_count).toBe(2)
    expect(selectData.rows).toEqual([
      { id: 1, label: 'alpha' },
      { id: 2, label: 'beta' },
    ])

    // Read-only PRAGMA & EXPLAIN succeed
    const pragmaRes = await runCli(['project', 'db', 'query',
      'PRAGMA table_info(items)',
      '--dir',
      appDir,
      '--json',
    ])
    expect(pragmaRes.exitCode).toBe(EXIT_CODES.OK)

    const explainRes = await runCli(['project', 'db', 'query',
      'EXPLAIN QUERY PLAN SELECT * FROM items',
      '--dir',
      appDir,
      '--json',
    ])
    expect(explainRes.exitCode).toBe(EXIT_CODES.OK)

    // Mutating SQL statements MUST be rejected with EXIT_CODES.FORBIDDEN (6)
    const forbiddenQueries = [
      "INSERT INTO items (id, label) VALUES (3, 'evil')",
      "UPDATE items SET label = 'pwned' WHERE id = 1",
      'DELETE FROM items WHERE id = 1',
      'DROP TABLE items',
      'ALTER TABLE items ADD COLUMN extra TEXT',
      'PRAGMA journal_mode = WAL',
      'SELECT * FROM items; DROP TABLE items;',
    ]
    for (const badSql of forbiddenQueries) {
      const res = await runCli(['project', 'db', 'query', '--sql', badSql, '--dir', appDir, '--json'])
      expect(res.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(JSON.parse(res.stdout).error.code).toBe('SQL_WRITE_FORBIDDEN')
    }

    // Remote db query returns structured plan
    const remotePlan = await runCli(['project', 'db', 'query',
      '--env',
      'sandbox',
      '--sql',
      'SELECT 1',
      '--dir',
      appDir,
      '--json',
    ])
    expect(remotePlan.exitCode).toBe(EXIT_CODES.OK)
    expect((JSON.parse(remotePlan.stdout).data as { mode: string }).mode).toBe('remote_plan')

    // db backup creates timestamped copy with matching SHA-256
    const backupRes = await runCli(['project', 'db', 'backup', '--dir', appDir, '--json'])
    expect(backupRes.exitCode).toBe(EXIT_CODES.OK)
    const backupData = JSON.parse(backupRes.stdout).data as {
      created: boolean
      backup_path: string
      sha256: string
    }
    expect(backupData.created).toBe(true)
    expect(existsSync(backupData.backup_path)).toBe(true)
    const expectedSha = createHash('sha256').update(readFileSync(backupData.backup_path)).digest('hex')
    expect(backupData.sha256).toBe(expectedSha)
  })

  it('env.set, env.secrets, and env.diff enforce 0600 permissions and never leak secret values', async () => {
    const appDir = await initSampleApp()
    const secretVal = 'pdl_sandbox_very_secret_987654321'

    const setDry = await runCli(['project', 'env', 'set',
      '--env',
      'sandbox',
      '--key',
      'PADDLE_API_KEY',
      '--value',
      secretVal,
      '--dir',
      appDir,
      '--dry-run',
      '--json',
    ])
    expect(setDry.exitCode).toBe(EXIT_CODES.OK)
    expect(setDry.stdout).not.toContain(secretVal)
    expect(existsSync(join(appDir, '.env.sandbox'))).toBe(false)

    const setReal = await runCli(['project', 'env', 'set',
      '--env',
      'sandbox',
      '--key',
      'PADDLE_API_KEY',
      '--value',
      secretVal,
      '--dir',
      appDir,
      '--json',
    ])
    expect(setReal.exitCode).toBe(EXIT_CODES.OK)
    expect(setReal.stdout).not.toContain(secretVal)
    const envFile = join(appDir, '.env.sandbox')
    expect(existsSync(envFile)).toBe(true)
    expect(statSync(envFile).mode & 0o777).toBe(0o600)

    const listRes = await runCli(['project', 'env', 'secrets',
      '--env',
      'sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    expect(listRes.stdout).not.toContain(secretVal)
    const listData = JSON.parse(listRes.stdout).data as { keys: string[] }
    expect(listData.keys).toContain('PADDLE_API_KEY')

    // env diff compares .env.example against .env.sandbox + wrangler.jsonc (read-only)
    writeFileSync(
      join(appDir, '.env.example'),
      'PADDLE_API_KEY=\nOPENAI_API_KEY=\nENVIRONMENT=sandbox\n',
      'utf8',
    )
    const diffRes = await runCli(['project', 'env', 'diff',
      '--env',
      'sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(diffRes.exitCode).toBe(EXIT_CODES.OK)
    expect(diffRes.stdout).not.toContain(secretVal)
    const diffData = JSON.parse(diffRes.stdout).data as {
      in_sync: boolean
      missing_keys: string[]
      present_keys: string[]
      extra_keys: string[]
    }
    expect(diffData.in_sync).toBe(false)
    expect(diffData.missing_keys).toEqual(['OPENAI_API_KEY'])
    expect(diffData.present_keys).toEqual(expect.arrayContaining(['PADDLE_API_KEY', 'ENVIRONMENT']))
    expect(diffData.extra_keys).toContain('PADDLE_ENV')
  })

  it('deploy.status and deploy.releases inspect wrangler/releases and optional live health/Dashboard endpoints', async () => {
    const appDir = await initSampleApp()

    // Before push: not_deployed
    const statusBefore = await runCli([
      'project', 'deploy',
      'status',
      '--env',
      'sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(statusBefore.exitCode).toBe(EXIT_CODES.OK)
    expect((JSON.parse(statusBefore.stdout).data as { status: string }).status).toBe('not_deployed')

    // A preview plan must not invent a provider receipt.
    const planRes = await runCli(['project', 'deploy', 'plan', '--env', 'sandbox', '--dir', appDir, '--json'])
    const planId = (JSON.parse(planRes.stdout).data as { plan_id: string }).plan_id
    const pushRes = await runCli([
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
    expect(pushRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(pushRes.stdout).error.code).toBe('PLAN_PREVIEW_ONLY')
    writeFileSync(
      join(appDir, '.aisaas', 'state', 'releases.json'),
      JSON.stringify([{
        release_id: 'rel-sandbox-local01', project_id: 'dx-demo', env: 'sandbox',
        commit_sha: '7654321', artifact_digest: 'abc123', deployed_at: '2026-02-01T00:00:00.000Z',
      }]),
    )

    // Also add a release record directly into .aisaas/releases.json to verify both paths work
    writeFileSync(
      join(appDir, '.aisaas', 'releases.json'),
      JSON.stringify(
        [
          {
            release_id: 'rel-sandbox-legacy01',
            project_id: 'dx-demo',
            env: 'sandbox',
            commit_sha: '1234567',
            artifact_digest: 'abc123',
            deployed_at: '2026-01-01T00:00:00.000Z',
          },
        ],
        null,
        2,
      ),
      'utf8',
    )

    // Ephemeral health + Dashboard releases endpoint
    let seenAuthHeader = ''
    const server = createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url === '/v1/projects/dx-demo/environments/sandbox/releases') {
        seenAuthHeader = String(req.headers.authorization ?? '')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            releases: [
              {
                release_id: 'rel-sandbox-remote99',
                project_id: 'dx-demo',
                env: 'sandbox',
                commit_sha: 'abcdef0',
                artifact_digest: 'sha256:remote',
                deployed_at: '2026-03-01T00:00:00.000Z',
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
    const port = (server.address() as AddressInfo).port
    const mockUrl = `http://127.0.0.1:${port}`

    try {
      const statusAfter = await runCli([
        'project', 'deploy',
        'status',
        '--env',
        'sandbox',
        '--site-url',
        mockUrl,
        '--dir',
        appDir,
        '--json',
      ])
      expect(statusAfter.exitCode).toBe(EXIT_CODES.OK)
      const statusData = JSON.parse(statusAfter.stdout).data as {
        status: string
        worker_name: string
        release_count: number
        health_check: { ok: boolean; status: number }
      }
      expect(statusData.status).toBe('deployed')
      expect(statusData.worker_name).toBe('dx-demo-sandbox')
      expect(statusData.release_count).toBe(2)
      expect(statusData.health_check.ok).toBe(true)
      expect(statusData.health_check.status).toBe(200)

      // Remote Dashboard lookup via standard --url + --token
      const remoteRelRes = await runCli([
        'project', 'deploy',
        'releases',
        '--env',
        'sandbox',
        '--project',
        'dx-demo',
        '--url',
        mockUrl,
        '--token',
        'tok-deploy-test',
        '--dir',
        appDir,
        '--json',
      ])
      expect(remoteRelRes.exitCode).toBe(EXIT_CODES.OK)
      expect(seenAuthHeader).toBe('Bearer tok-deploy-test')
      const remoteRelData = JSON.parse(remoteRelRes.stdout).data as {
        source: string
        releases: Array<{ release_id: string }>
      }
      expect(remoteRelData.source).toBe('dashboard_api')
      expect(remoteRelData.releases[0]?.release_id).toBe('rel-sandbox-remote99')
    } finally {
      server.close()
    }

    const relRes = await runCli([
      'project', 'deploy',
      'releases',
      '--env',
      'sandbox',
      '--project',
      'dx-demo',
      '--dir',
      appDir,
      '--json',
    ])
    expect(relRes.exitCode).toBe(EXIT_CODES.OK)
    const relData = JSON.parse(relRes.stdout).data as {
      count: number
      releases: Array<{ release_id: string }>
    }
    expect(relData.count).toBe(2)
    expect(relData.releases.map((r) => r.release_id)).toContain('rel-sandbox-legacy01')
  })

  it('growth.economics and app.inspect read local cost telemetry, Dashboard unit-economics, and server/jobs/', async () => {
    const appDir = await initSampleApp()

    mkdirSync(join(appDir, '.aisaas', 'state'), { recursive: true })
    writeFileSync(
      join(appDir, '.aisaas', 'state', 'costs.jsonl'),
      [
        JSON.stringify({
          env: 'local',
          feature: 'analyzer',
          provider: 'openai',
          tokens_in: 500,
          tokens_out: 250,
          cost_usd: 0.75,
        }),
        JSON.stringify({
          env: 'local',
          feature: 'analyzer',
          provider: 'openai',
          tokens_in: 300,
          tokens_out: 200,
          cost_usd: 0.75,
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const localEcon = await runCli(['growth', 'economics', '--env', 'local', '--dir', appDir, '--json'])
    expect(localEcon.exitCode).toBe(EXIT_CODES.OK)

    const server = createServer((req, res) => {
      if (req.url?.startsWith('/v1/projects/dx-demo/environments/production/unit-economics')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ total_cost_usd: 4.2, layers: { ai_usage_cost_usd: 4.2 }, active_users: 100 }))
        return
      }
      if (req.url?.startsWith('/v1/projects/dx-demo/environments/production/revenue')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ net_revenue_usd: 42.0 }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port
    try {
      const dashEcon = await runCli([
        'growth',
        'economics',
        '--project',
        'dx-demo',
        '--env',
        'production',
        '--url',
        `http://127.0.0.1:${port}`,
        '--token',
        'tok-test',
        '--json',
      ])
      expect(dashEcon.exitCode).toBe(EXIT_CODES.OK)
    } finally {
      server.close()
    }

    writeFileSync(
      join(appDir, '.aisaas', 'state', 'jobs.jsonl'),
      JSON.stringify({
        job_id: 'cleanup',
        status: 'succeeded',
        finished_at: '2026-12-20T00:00:00Z',
      }) + '\n',
      'utf8',
    )
    const inspectRes = await runCli(['project', 'inspect', '--dir', appDir, '--json'])
    expect(inspectRes.exitCode).toBe(EXIT_CODES.OK)
    const inspectData = JSON.parse(inspectRes.stdout).data as {
      job_count: number
      jobs: Array<{ job_id: string; exported_functions: string[]; status: string }>
    }
    expect(inspectData.job_count).toBeGreaterThanOrEqual(1)
    const cleanupJob = inspectData.jobs.find((j) => j.job_id === 'cleanup')
    expect(cleanupJob).toBeDefined()
    expect(cleanupJob?.exported_functions).toContain('runCleanupJob')
  })

  it('ticket create/show/list/close works offline with --env local', async () => {
    const dir = makeTempDir('aisaas-ticket-local-')

    const created = await runCli([
      'ops',
      'ticket',
      'create',
      '--project',
      'dx-demo',
      '--env',
      'local',
      '--type',
      'bug',
      '--title',
      'Broken pricing CTA',
      '--priority',
      'P0',
      '--dir',
      dir,
      '--json',
    ])
    expect(created.exitCode).toBe(EXIT_CODES.OK)
    const createdPayload = JSON.parse(created.stdout).data as Record<string, unknown>
    const ticketObj = (createdPayload.ticket as Record<string, unknown>) ?? createdPayload
    const tId = String(ticketObj.ticket_id ?? ticketObj.id ?? '')
    expect(tId.length).toBeGreaterThan(0)

    const showRes = await runCli([
      'ops',
      'ticket',
      'show',
      tId,
      '--env',
      'local',
      '--dir',
      dir,
      '--json',
    ])
    expect(showRes.exitCode).toBe(EXIT_CODES.OK)

    const closeRes = await runCli([
      'ops',
      'ticket',
      'close',
      tId,
      '--env',
      'local',
      '--reason',
      'fixed',
      '--dir',
      dir,
      '--json',
    ])
    expect(closeRes.exitCode).toBe(EXIT_CODES.OK)
  })
})
