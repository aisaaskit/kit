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
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  hasLocalOrGlobalWrangler,
  isWranglerMissingOutput,
  isWranglerMissingResult,
  resolveWranglerBin,
} from '../core/wrangler.js'
import { createCliRuntime, runCli } from '../index.js'
import { resolveLocalSqlitePath, resolveLocalSqliteTarget } from '../services/project/db.js'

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

async function initSampleApp(): Promise<string> {
  const root = makeTempDir('aisaas-v029-')
  const appDir = join(root, 'sample-app')
  const res = await runCli([
    'project',
    'init',
    'Sample App',
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

describe('v0.2.9 P1 CLI defect fixes', () => {
  it('TK-ce33d4754a3e: db.seed --env local seeds into existing Wrangler local D1 sqlite without creating .aisaas/local.sqlite, and db.query/db.backup resolve the same DB with source metadata', async () => {
    const appDir = await initSampleApp()

    const miniflareDir = join(
      appDir,
      '.wrangler',
      'state',
      'v3',
      'd1',
      'miniflare-D1DatabaseObject',
    )
    mkdirSync(miniflareDir, { recursive: true })
    const wranglerDbPath = join(miniflareDir, 'd1-active.sqlite')

    const { DatabaseSync } = await import('node:sqlite')
    const initDb = new DatabaseSync(wranglerDbPath)
    initDb.exec("CREATE TABLE existing_probe (origin TEXT); INSERT INTO existing_probe VALUES ('wrangler');")
    initDb.close()

    writeFileSync(
      join(appDir, 'database', 'seed.sql'),
      `INSERT OR IGNORE INTO first_party_events (event_id, event_name, visitor_id, path, occurred_at)
VALUES ('ev-wrangler-1', 'page_view', 'v-1', '/', '2026-12-21T00:00:00.000Z');
`,
      'utf8',
    )

    // Dry-run resolves Wrangler D1 and does not create .aisaas/local.sqlite
    const seedDry = await runCli(['project', 'db', 'seed', '--env', 'local', '--dry-run', '--dir', appDir, '--json'])
    expect(seedDry.exitCode).toBe(EXIT_CODES.OK)
    const seedDryData = JSON.parse(seedDry.stdout).data as {
      db_path: string
      source: string
      dry_run: boolean
    }
    expect(seedDryData.dry_run).toBe(true)
    expect(seedDryData.db_path).toBe(wranglerDbPath)
    expect(seedDryData.source).toBe('wrangler_d1')
    expect(existsSync(join(appDir, '.aisaas', 'local.sqlite'))).toBe(false)

    // Real seed writes into the existing Wrangler local D1 sqlite (no split DB!)
    const seed1 = await runCli(['project', 'db', 'seed', '--env', 'local', '--dir', appDir, '--json'])
    expect(seed1.exitCode).toBe(EXIT_CODES.OK)
    const seed1Data = JSON.parse(seed1.stdout).data as {
      executed: boolean
      db_path: string
      source: string
      migrations_applied: string[]
    }
    expect(seed1Data.executed).toBe(true)
    expect(seed1Data.db_path).toBe(wranglerDbPath)
    expect(seed1Data.source).toBe('wrangler_d1')
    expect(seed1Data.migrations_applied).toContain('0001_init.sql')
    expect(existsSync(join(appDir, '.aisaas', 'local.sqlite'))).toBe(false)

    // Re-running db.seed is idempotent on the same Wrangler D1 sqlite
    const seed2 = await runCli(['project', 'db', 'seed', '--env', 'local', '--dir', appDir, '--json'])
    expect(seed2.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(seed2.stdout).data.source).toBe('wrangler_d1')

    // db.query resolves the exact same Wrangler D1 sqlite and sees both pre-existing + seeded rows
    const querySeeded = await runCli(['project', 'db', 'query',
      '--env',
      'local',
      '--sql',
      'SELECT event_id, event_name FROM first_party_events',
      '--dir',
      appDir,
      '--json',
    ])
    expect(querySeeded.exitCode).toBe(EXIT_CODES.OK)
    const querySeededData = JSON.parse(querySeeded.stdout).data as {
      db_path: string
      source: string
      rows: Array<{ event_id: string; event_name: string }>
    }
    expect(querySeededData.db_path).toBe(wranglerDbPath)
    expect(querySeededData.source).toBe('wrangler_d1')
    expect(querySeededData.rows).toEqual([{ event_id: 'ev-wrangler-1', event_name: 'page_view' }])

    const queryProbe = await runCli(['project', 'db', 'query',
      '--env',
      'local',
      '--sql',
      'SELECT origin FROM existing_probe',
      '--dir',
      appDir,
      '--json',
    ])
    expect(queryProbe.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(queryProbe.stdout).data.rows).toEqual([{ origin: 'wrangler' }])

    // db.backup also resolves the same Wrangler D1 sqlite and reports source='wrangler_d1'
    const backupRes = await runCli(['project', 'db', 'backup', '--env', 'local', '--dir', appDir, '--json'])
    expect(backupRes.exitCode).toBe(EXIT_CODES.OK)
    const backupData = JSON.parse(backupRes.stdout).data as {
      db_path: string
      source: string
      created: boolean
    }
    expect(backupData.created).toBe(true)
    expect(backupData.db_path).toBe(wranglerDbPath)
    expect(backupData.source).toBe('wrangler_d1')

    // Even if a stale .aisaas/local.sqlite exists alongside Wrangler D1, Wrangler D1 still wins consistently
    const staleLocal = join(appDir, '.aisaas', 'local.sqlite')
    mkdirSync(join(appDir, '.aisaas'), { recursive: true })
    const staleDb = new DatabaseSync(staleLocal)
    staleDb.exec("CREATE TABLE existing_probe (origin TEXT); INSERT INTO existing_probe VALUES ('stale');")
    staleDb.close()
    expect(resolveLocalSqliteTarget(appDir)).toEqual({ path: wranglerDbPath, source: 'wrangler_d1' })
    expect(resolveLocalSqlitePath(appDir)).toBe(wranglerDbPath)

    // Explicit --db overrides Wrangler D1 and reports source='explicit'
    const explicitPath = join(appDir, 'custom.sqlite')
    const explicitSeed = await runCli(['project', 'db', 'seed',
      '--env',
      'local',
      '--db',
      explicitPath,
      '--dir',
      appDir,
      '--json',
    ])
    expect(explicitSeed.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(explicitSeed.stdout).data).toMatchObject({
      db_path: explicitPath,
      source: 'explicit',
    })

    const explicitQuery = await runCli(['project', 'db', 'query',
      '--env',
      'local',
      '--db',
      explicitPath,
      '--sql',
      'SELECT event_id FROM first_party_events',
      '--dir',
      appDir,
      '--json',
    ])
    expect(explicitQuery.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(explicitQuery.stdout).data).toMatchObject({
      db_path: explicitPath,
      source: 'explicit',
      rows: [{ event_id: 'ev-wrangler-1' }],
    })
  })

  it('TK-ce33d4754a3e: db.seed --env local falls back to creating .aisaas/local.sqlite with source=local_sqlite when no Wrangler D1 exists', async () => {
    const appDir = await initSampleApp()
    writeFileSync(
      join(appDir, 'database', 'seed.sql'),
      `INSERT OR IGNORE INTO first_party_events (event_id, event_name, visitor_id, path, occurred_at)
VALUES ('ev-local-1', 'page_view', 'v-1', '/', '2026-12-21T00:00:00.000Z');
`,
      'utf8',
    )

    const expectedLocalPath = join(appDir, '.aisaas', 'local.sqlite')
    const seedRes = await runCli(['project', 'db', 'seed', '--env', 'local', '--dir', appDir, '--json'])
    expect(seedRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(seedRes.stdout).data).toMatchObject({
      executed: true,
      db_path: expectedLocalPath,
      source: 'local_sqlite',
    })
    expect(existsSync(expectedLocalPath)).toBe(true)

    const queryRes = await runCli(['project', 'db', 'query',
      '--env',
      'local',
      '--sql',
      'SELECT event_id FROM first_party_events',
      '--dir',
      appDir,
      '--json',
    ])
    expect(queryRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(queryRes.stdout).data).toMatchObject({
      db_path: expectedLocalPath,
      source: 'local_sqlite',
      rows: [{ event_id: 'ev-local-1' }],
    })

    const backupRes = await runCli(['project', 'db', 'backup', '--env', 'local', '--dir', appDir, '--json'])
    expect(backupRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(backupRes.stdout).data).toMatchObject({
      db_path: expectedLocalPath,
      source: 'local_sqlite',
      created: true,
    })
  })

  it('TK-51bf8ea8286a: detects missing local/global wrangler and classifies env provision failure as WRANGLER_NOT_INSTALLED (non-remote, non-retryable)', async () => {
    // 1. Output & result detection helpers
    expect(isWranglerMissingOutput('npm error canceled due to missing packages')).toBe(true)
    expect(isWranglerMissingOutput('npm ERR! could not determine executable to run')).toBe(true)
    expect(isWranglerMissingOutput('sh: wrangler: command not found')).toBe(true)
    expect(isWranglerMissingOutput('spawn wrangler ENOENT')).toBe(true)
    expect(isWranglerMissingOutput('Authentication error [code: 10000]')).toBe(false)

    expect(
      isWranglerMissingResult({ status: 127, stdout: '', stderr: '' }),
    ).toBe(true)
    expect(
      isWranglerMissingResult({
        status: null,
        stdout: '',
        stderr: '',
        error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
      }),
    ).toBe(true)
    expect(
      isWranglerMissingResult({
        status: 1,
        stdout: '',
        stderr: 'Cloudflare API 503 Service Unavailable',
      }),
    ).toBe(false)

    // 2. Parent directory node_modules/.bin/wrangler resolution (like Node module resolution)
    const monoRoot = makeTempDir('aisaas-mono-wrangler-')
    const nestedApp = join(monoRoot, 'apps', 'demo')
    mkdirSync(nestedApp, { recursive: true })
    const parentBinDir = join(monoRoot, 'node_modules', '.bin')
    mkdirSync(parentBinDir, { recursive: true })
    const parentWrangler = join(parentBinDir, process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler')
    writeFileSync(parentWrangler, '#!/usr/bin/env bash\necho ok\n', { mode: 0o755 })

    const prevBin = process.env.AISAAS_WRANGLER_BIN
    const prevPath = process.env.PATH
    delete process.env.AISAAS_WRANGLER_BIN
    try {
      expect(hasLocalOrGlobalWrangler(nestedApp, '')).toBe(true)
      expect(resolveWranglerBin(nestedApp, '')).toEqual({ cmd: parentWrangler, prefixArgs: [] })

      // Isolated directory with no local/ancestor node_modules/.bin/wrangler and empty PATH
      const appDir = await initSampleApp()
      expect(hasLocalOrGlobalWrangler(appDir, '')).toBe(false)

      // Dry-run still succeeds even without wrangler installed
      process.env.PATH = ''
      const dryRes = await runCli(['project', 'env', 'provision', '--env', 'sandbox', '--dry-run', '--dir', appDir, '--json'])
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)

      // Real env provision fails fast with WRANGLER_NOT_INSTALLED (NOT WRANGLER_D1_LIST_FAILED)
      const missingRes = await runCli(['project', 'env', 'provision', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(missingRes.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
      const missingEnv = JSON.parse(missingRes.stdout) as {
        ok: boolean
        error: { code: string; category: string; retryable: boolean; reason: string; hint?: string }
      }
      expect(missingEnv.ok).toBe(false)
      expect(missingEnv.error.code).toBe('WRANGLER_NOT_INSTALLED')
      expect(missingEnv.error.category).not.toBe('remote')
      expect(missingEnv.error.retryable).toBe(false)
      expect(missingEnv.error.reason).toContain('pnpm install')

      // Fallback detection: if a shim / npx --no-install fails with "canceled due to missing packages", also classify as WRANGLER_NOT_INSTALLED
      const shimDir = makeTempDir('aisaas-npx-missing-shim-')
      const npxShim = join(shimDir, 'wrangler-npx-missing.sh')
      writeFileSync(
        npxShim,
        '#!/usr/bin/env bash\necho "npm error canceled due to missing packages" >&2\nexit 1\n',
        'utf8',
      )
      chmodSync(npxShim, 0o755)
      process.env.PATH = prevPath ?? ''
      process.env.AISAAS_WRANGLER_BIN = npxShim

      const shimRes = await runCli(['project', 'env', 'provision', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(shimRes.exitCode).toBe(EXIT_CODES.CAPABILITY_UNAVAILABLE)
      const shimEnv = JSON.parse(shimRes.stdout) as {
        error: { code: string; category: string; retryable: boolean }
      }
      expect(shimEnv.error.code).toBe('WRANGLER_NOT_INSTALLED')
      expect(shimEnv.error.category).not.toBe('remote')
      expect(shimEnv.error.retryable).toBe(false)

      // Genuine remote failure from an installed wrangler still reports WRANGLER_D1_LIST_FAILED
      const remoteFailShim = join(shimDir, 'wrangler-remote-fail.sh')
      writeFileSync(
        remoteFailShim,
        '#!/usr/bin/env bash\necho "Cloudflare API 503 upstream timeout" >&2\nexit 1\n',
        'utf8',
      )
      chmodSync(remoteFailShim, 0o755)
      process.env.AISAAS_WRANGLER_BIN = remoteFailShim

      const remoteRes = await runCli(['project', 'env', 'provision', '--env', 'sandbox', '--dir', appDir, '--json'])
      expect(remoteRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      const remoteEnv = JSON.parse(remoteRes.stdout) as {
        error: { code: string; category: string; retryable: boolean }
      }
      expect(remoteEnv.error.code).toBe('WRANGLER_D1_LIST_FAILED')
      expect(remoteEnv.error.category).toBe('remote')
      expect(remoteEnv.error.retryable).toBe(true)
    } finally {
      if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
      else process.env.AISAAS_WRANGLER_BIN = prevBin
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  }, 15_000)

  it('TK-f850d1265cd7: ticket.comment accepts --env local, appends comments to .aisaas/state/tickets.json, increments thread_seq, and surfaces threads in ticket.show', async () => {
    const workDir = makeTempDir('aisaas-local-ticket-comment-')

    // Schema check: ticket.comment exposes local in env enum and supports --dir
    const { registry } = createCliRuntime({ cwd: workDir })
    const commentSpec = registry.listAll().find((e) => e.spec.id === 'ops.ticket.comment')?.spec
    const props = commentSpec?.inputSchema?.properties as Record<string, { enum?: string[] }> | undefined
    expect(props?.env?.enum).toEqual(['local', 'sandbox', 'production'])
    expect(props?.dir).toBeDefined()

    // 1. Create a local ticket
    const createRes = await runCli([
      'ops',
      'ticket',
      'create',
      '--env',
      'local',
      '--type',
      'bug',
      '--title',
      'Broken export button',
      '--priority',
      'P1',
      '--dir',
      workDir,
      '--json',
    ])
    expect(createRes.exitCode).toBe(EXIT_CODES.OK)
    const ticketId = (JSON.parse(createRes.stdout).data as { ticket_id: string }).ticket_id

    // 2. Append first comment with --author and --body
    const c1Res = await runCli([
      'ops',
      'ticket',
      'comment',
      ticketId,
      '--env',
      'local',
      '--author',
      'qa-agent',
      '--body',
      'Reproduced 500 on /api/export',
      '--dir',
      workDir,
      '--json',
    ])
    expect(c1Res.exitCode).toBe(EXIT_CODES.OK)
    const c1Data = JSON.parse(c1Res.stdout).data as {
      ok: boolean
      source: string
      ticket_id: string
      thread_seq: number
      author: string
      author_kind: string
      body: string
      threads: Array<{ thread_seq: number; author: string; body: string }>
    }
    expect(c1Data.ok).toBe(true)
    expect(c1Data.source).toBe('local_state')
    expect(c1Data.ticket_id).toBe(ticketId)
    expect(c1Data.thread_seq).toBe(1)
    expect(c1Data.author).toBe('qa-agent')
    expect(c1Data.author_kind).toBe('agent')
    expect(c1Data.body).toBe('Reproduced 500 on /api/export')
    expect(c1Data.threads).toHaveLength(1)

    // 3. Append second comment using --message alias and default human author
    const c2Res = await runCli([
      'ops',
      'ticket',
      'comment',
      ticketId,
      '--env',
      'local',
      '--message',
      'Patched null guard and verified locally',
      '--dir',
      workDir,
      '--json',
    ])
    expect(c2Res.exitCode).toBe(EXIT_CODES.OK)
    const c2Data = JSON.parse(c2Res.stdout).data as {
      thread_seq: number
      author: string
      author_kind: string
      body: string
      threads: Array<{ thread_seq: number; author: string; body: string }>
    }
    expect(c2Data.thread_seq).toBe(2)
    expect(c2Data.author).toBe('cli-user')
    expect(c2Data.author_kind).toBe('human')
    expect(c2Data.body).toBe('Patched null guard and verified locally')
    expect(c2Data.threads).toHaveLength(2)

    // 4. Dry-run does not persist a third comment
    const dryRes = await runCli([
      'ops',
      'ticket',
      'comment',
      ticketId,
      '--env',
      'local',
      '--body',
      'Dry run only',
      '--dry-run',
      '--dir',
      workDir,
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(dryRes.stdout).data).toMatchObject({
      dry_run: true,
      thread_seq: 3,
      body: 'Dry run only',
    })

    // 5. Verify persisted state in .aisaas/state/tickets.json and ticket.show output
    const ticketsJson = JSON.parse(
      readFileSync(join(workDir, '.aisaas', 'state', 'tickets.json'), 'utf8'),
    ) as { tickets: Array<{ ticket_id: string; thread_seq: number; threads: Array<{ body: string; author: string; thread_seq: number }> }> }
    const stored = ticketsJson.tickets.find((t) => t.ticket_id === ticketId)
    expect(stored?.thread_seq).toBe(2)
    expect(stored?.threads.map((t) => ({ seq: t.thread_seq, author: t.author, body: t.body }))).toEqual([
      { seq: 1, author: 'qa-agent', body: 'Reproduced 500 on /api/export' },
      { seq: 2, author: 'cli-user', body: 'Patched null guard and verified locally' },
    ])

    const showRes = await runCli(['ops', 'ticket', 'show', ticketId, '--env', 'local', '--dir', workDir, '--json'])
    expect(showRes.exitCode).toBe(EXIT_CODES.OK)
    const showData = JSON.parse(showRes.stdout).data as {
      ticket: { thread_seq: number }
      threads: Array<{ thread_seq: number; author: string; body: string }>
    }
    expect(showData.ticket.thread_seq).toBe(2)
    expect(showData.threads).toHaveLength(2)
    expect(showData.threads[0].body).toBe('Reproduced 500 on /api/export')
    expect(showData.threads[1].body).toBe('Patched null guard and verified locally')

    // 6. Missing local ticket ID returns TICKET_NOT_FOUND
    const missingRes = await runCli([
      'ops',
      'ticket',
      'comment',
      'TK-999',
      '--env',
      'local',
      '--body',
      'Does not exist',
      '--dir',
      workDir,
      '--json',
    ])
    expect(missingRes.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
    expect(JSON.parse(missingRes.stdout).error.code).toBe('TICKET_NOT_FOUND')
  })
})
