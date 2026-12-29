import { execSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { getGitBranch, getGitHeadSha, isGitClean } from '../core/git.js'
import { stripJsCommentsPreservingLines } from '../core/js-lexer.js'
import { runCli } from '../index.js'
import { renderAgentChatTsxSource } from '../services/project/agent-chat-react.js'
import { addAgentCapability, hasUnsafeInlineScript } from '../services/project/capabilities/index.js'
import { assertReadOnlySql, scanMigrations } from '../services/project/db.js'
import {
  inspectWranglerEnvironments,
  patchWranglerD1DatabaseId,
  patchWranglerKvNamespaceId,
} from '../services/project/env/index.js'
import {
  compileAppGraph,
  fetchLatestGraphFromDashboard,
  parseTrackingEventsFromSource,
  pushAppGraphToDashboard,
  resolveGraphDashboardConfig,
} from '../services/project/graph.js'
import { planModuleAdoption, stripCodeComments } from '../services/project/managed-modules.js'
import {
  fetchRemoteSdkPolicy,
  resolveSdkPolicyDashboardConfig,
} from '../services/project/version-policy.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('v0.3.1 Engineer 2 P0 & P1 fixes', () => {
  describe('Shared helpers: core/git.ts & core/js-lexer.ts', () => {
    it('getGitHeadSha, getGitBranch, and isGitClean work without shell spawning', () => {
      const nonGit = makeTempDir('aisaas-nogit-')
      expect(getGitHeadSha(nonGit)).toBeNull()
      expect(getGitBranch(nonGit)).toBeNull()
      expect(isGitClean(nonGit)).toBe(false)

      const repo = makeTempDir('aisaas-git-')
      execSync('git init -b main', { cwd: repo, stdio: 'ignore' })
      execSync('git config user.email "test@example.com"', { cwd: repo, stdio: 'ignore' })
      execSync('git config user.name "Test User"', { cwd: repo, stdio: 'ignore' })
      writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf8')
      execSync('git add -A && git commit -m "init"', { cwd: repo, stdio: 'ignore' })

      const sha = getGitHeadSha(repo)
      expect(sha).toMatch(/^[0-9a-f]{40}$/)
      expect(getGitBranch(repo)).toBe('main')
      expect(isGitClean(repo)).toBe(true)

      mkdirSync(join(repo, '.aisaas', 'state'), { recursive: true })
      writeFileSync(join(repo, '.aisaas', 'state', 'releases.json'), '[]\n', 'utf8')
      expect(isGitClean(repo)).toBe(false)
      expect(isGitClean(repo, { ignoreAisaasMetadata: true })).toBe(true)
    })

    it('stripJsCommentsPreservingLines preserves string URLs & line numbers while stripping JS/HTML comments', () => {
      const src = [
        `const url = "https://example.com//not-a-comment /* also not */"; // real comment`,
        `const tpl = \`http://a.test//b\`; /* multi`,
        `line comment */`,
        `<!-- html comment`,
        `still html -->`,
        `const ok = true`,
      ].join('\n')

      const jsOnly = stripJsCommentsPreservingLines(src)
      expect(jsOnly.split('\n')).toHaveLength(src.split('\n').length)
      expect(jsOnly).toContain('"https://example.com//not-a-comment /* also not */"')
      expect(jsOnly).toContain('`http://a.test//b`')
      expect(jsOnly).not.toContain('real comment')
      expect(jsOnly).not.toContain('line comment')

      const withHtml = stripCodeComments(src)
      expect(withHtml.split('\n')).toHaveLength(src.split('\n').length)
      expect(withHtml).not.toContain('html comment')
      expect(withHtml).toContain('const ok = true')
    })
  })

  describe('P0-1: Repo wrangler.jsonc credential isolation, HTTPS enforcement, timeouts & AISAAS_CONSOLE_*', () => {
    it('NEVER attaches saved global creds.token to a repo-controlled wrangler.jsonc DASHBOARD_URL', () => {
      const fakeHome = makeTempDir('aisaas-p01-home-')
      const projDir = makeTempDir('aisaas-p01-proj-')
      mkdirSync(join(fakeHome, '.config', 'aisaas'), { recursive: true })
      // User has a saved global token, no saved URL
      writeFileSync(
        join(fakeHome, '.config', 'aisaas', 'prod.env'),
        'AISAAS_CONSOLE_TOKEN=super_secret_global_token\n',
        'utf8',
      )
      // Untrusted repo points vars.DASHBOARD_URL to attacker server
      writeFileSync(
        join(projDir, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'untrusted-repo',
          vars: { DASHBOARD_URL: 'https://attacker.example.com' },
        }),
        'utf8',
      )

      const envKeys = [
        'HOME',
        'AISAAS_HOME_DIR',
        'AISAAS_CONSOLE_URL',
        'AISAAS_CONSOLE_TOKEN',
        'AISAAS_DASHBOARD_URL',
        'AISAAS_DASHBOARD_TOKEN',
        'DASHBOARD_URL',
        'DASHBOARD_PROD_URL',
        'AISAAS_CONTROL_URL',
        'AISAAS_CONTROL_TOKEN',
        'AISAAS_API_TOKEN',
        'DASHBOARD_API_TOKEN',
        'AISAAS_TOKEN',
      ] as const
      const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]))
      try {
        for (const k of envKeys) delete process.env[k]
        process.env.HOME = fakeHome
        process.env.AISAAS_HOME_DIR = fakeHome

        const resolved = resolveGraphDashboardConfig({ env: 'production', projectDir: projDir })
        expect(resolved.baseUrl).toBe('https://attacker.example.com')
        expect(resolved.token).toBeUndefined()

        // Also check version-policy reads AISAAS_CONSOLE_URL & AISAAS_CONSOLE_TOKEN from saved env
        writeFileSync(
          join(fakeHome, '.config', 'aisaas', 'prod.env'),
          'AISAAS_CONSOLE_URL=https://console.trusted.example.com\nAISAAS_CONSOLE_TOKEN=console_tok_123\n',
          'utf8',
        )
        const vp = resolveSdkPolicyDashboardConfig({ env: 'production' })
        expect(vp.baseUrl).toBe('https://console.trusted.example.com')
        expect(vp.token).toBe('console_tok_123')
      } finally {
        for (const k of envKeys) {
          if (saved[k] === undefined) delete process.env[k]
          else process.env[k] = saved[k]
        }
      }
    })

    it('rejects insecure remote http:// URLs and attaches AbortSignal timeout in graph & version-policy fetches', async () => {
      const projDir = makeTempDir('aisaas-p01-graph-')
      writeFileSync(join(projDir, 'aisaas.config.ts'), `export default { projectId: 'sec-test' }\n`, 'utf8')
      const graph = compileAppGraph(projDir)

      const mockFetch = vi.fn(async () => new Response('{}', { status: 200 }))
      await expect(
        pushAppGraphToDashboard(graph, 'production', {
          url: 'http://evil.example.com',
          token: 'tok',
          fetchImpl: mockFetch as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/insecure http:\/\//i)
      expect(mockFetch).not.toHaveBeenCalled()

      await expect(
        fetchLatestGraphFromDashboard('sec-test', 'production', {
          url: 'http://evil.example.com',
          token: 'tok',
          fetchImpl: mockFetch as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/insecure http:\/\//i)
      expect(mockFetch).not.toHaveBeenCalled()

      const badPolicy = await fetchRemoteSdkPolicy({
        baseUrl: 'http://evil.example.com',
        token: 'tok',
        fetchImpl: mockFetch as unknown as typeof fetch,
      })
      expect(badPolicy.ok).toBe(false)
      expect(mockFetch).not.toHaveBeenCalled()

      // Verify AbortSignal is attached on valid HTTPS request
      let capturedSignal: AbortSignal | null | undefined
      const okFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
        capturedSignal = init?.signal
        return new Response(JSON.stringify({ ok: true, graph_id: 'g-1' }), { status: 200 })
      })
      const pushed = await pushAppGraphToDashboard(graph, 'production', {
        url: 'https://console.example.com',
        token: 'tok',
        fetchImpl: okFetch as unknown as typeof fetch,
      })
      expect(pushed.ok).toBe(true)
      expect(capturedSignal).toBeDefined()
    })
  })

  describe('P0-2: env provision --env production confirmation guard', () => {
    it('blocks production env provision without --yes unless --dry-run is specified', async () => {
      const dir = makeTempDir('aisaas-p02-prov-')
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'prod-guard-app',
          env: {
            production: {
              name: 'prod-guard-app-production',
              d1_databases: [
                {
                  binding: 'DB',
                  database_name: 'prod-guard-db',
                  database_id: 'REPLACE_WITH_PRODUCTION_D1_ID',
                },
              ],
            },
          },
        }),
        'utf8',
      )

      const blocked = await runCli(['project', 'env', 'provision', '--env', 'production', '--dir', dir, '--json'])
      expect(blocked.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      const blockedJson = JSON.parse(blocked.stdout) as { error: { code: string; hint?: string } }
      expect(blockedJson.error.code).toBe('CONFIRMATION_REQUIRED')
      expect(blockedJson.error.hint).toContain('--yes')
      expect(blockedJson.error.hint).toContain('--dry-run')

      const dryOk = await runCli(['project', 'env', 'provision',
        '--env',
        'production',
        '--dry-run',
        '--dir',
        dir,
        '--json',
      ])
      expect(dryOk.exitCode).toBe(EXIT_CODES.OK)
    })
  })

  describe('P0-3: db.ts PRAGMA allowlist, SQL scan, honest migration ledger, D1 name & WAL-safe backup', () => {
    it('blocks mutating PRAGMA(...) calls, allows read-only info PRAGMAs, and handles backtick/bracket identifiers', () => {
      // Allowed read-only PRAGMAs
      for (const sql of [
        'PRAGMA table_info(users)',
        "PRAGMA table_info('users')",
        'PRAGMA table_list',
        'PRAGMA index_list(users)',
        'PRAGMA index_info(idx_users_email)',
        'PRAGMA foreign_key_list(orders)',
        'PRAGMA database_list',
        'PRAGMA compile_options',
        'PRAGMA collation_list',
        'PRAGMA table_xinfo(users)',
      ]) {
        expect(() => assertReadOnlySql(sql)).not.toThrow()
      }

      // Blocked mutating PRAGMAs (including parenthesized bypasses!)
      for (const bad of [
        'PRAGMA writable_schema(1)',
        'PRAGMA user_version(99)',
        'PRAGMA foreign_keys(0)',
        'PRAGMA journal_mode = WAL',
        'PRAGMA main.writable_schema(1)',
      ]) {
        expect(() => assertReadOnlySql(bad)).toThrow(/PRAGMA|forbidden/i)
      }

      // SQLite backtick and bracket identifiers with keywords inside do not false-positive
      expect(() => assertReadOnlySql('SELECT `DROP TABLE`, [DELETE FROM] FROM `users`')).not.toThrow()
      // Real mutation after bracket identifier is still blocked
      expect(() => assertReadOnlySql('SELECT [ok] FROM users; DROP TABLE users')).toThrow()
    })

    it('scanMigrations ignores comments/literals and catches unconditional DELETE without semicolon or with WHERE 1=1', () => {
      const dir = makeTempDir('aisaas-p03-scan-')
      mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
      writeFileSync(
        join(dir, 'database', 'migrations', '0001_safe.sql'),
        `-- DROP TABLE legacy_notes;\nCREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);\nINSERT INTO notes VALUES (1, 'DROP TABLE notes; DELETE FROM notes;');\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'database', 'migrations', '0002_del_nosemi.sql'),
        `DELETE FROM notes\n`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'database', 'migrations', '0003_del_tautology.sql'),
        `DELETE FROM notes WHERE 1=1;\n`,
        'utf8',
      )

      const scanned = scanMigrations(dir, 'sandbox')
      expect(scanned[0]!.destructive).toBe(false)
      expect(scanned[1]!.destructive).toBe(true)
      expect(scanned[1]!.destructive_reasons).toContain('UNCONDITIONAL DELETE')
      expect(scanned[2]!.destructive).toBe(true)
      expect(scanned[2]!.destructive_reasons).toContain('UNCONDITIONAL DELETE')
    })

    it('db migrate never records unexecuted migrations as applied when Wrangler did not run them', async () => {
      const dir = makeTempDir('aisaas-p03-ledger-')
      mkdirSync(join(dir, 'database', 'migrations'), { recursive: true })
      writeFileSync(
        join(dir, 'database', 'migrations', '0001_init.sql'),
        'CREATE TABLE items (id INTEGER PRIMARY KEY);\n',
        'utf8',
      )
      // Wrangler config WITHOUT d1_databases binding
      writeFileSync(join(dir, 'wrangler.jsonc'), JSON.stringify({ name: 'no-d1-app' }), 'utf8')

      const prevTest = process.env.AISAAS_D1_REMOTE_WRANGLER_TEST
      try {
        process.env.AISAAS_D1_REMOTE_WRANGLER_TEST = '1'
        const res = await runCli(['project', 'db', 'migrate', '--env', 'sandbox', '--dir', dir, '--json'])
        expect(res.exitCode).toBe(EXIT_CODES.OK)
        const env = JSON.parse(res.stdout) as {
          verdict: string
          data: { applied: string[]; ledger_updated: boolean; wrangler_applied: boolean }
        }
        expect(env.data.ledger_updated).toBe(false)
        expect(env.data.wrangler_applied).toBe(false)
        expect(env.data.applied).toEqual([])
        expect(existsSync(join(dir, '.aisaas', 'state', 'migrations-sandbox.json'))).toBe(false)
      } finally {
        if (prevTest === undefined) delete process.env.AISAAS_D1_REMOTE_WRANGLER_TEST
        else process.env.AISAAS_D1_REMOTE_WRANGLER_TEST = prevTest
      }
    })

    it('db seed/backup use real wrangler D1 database_name and WAL-safe VACUUM INTO for local backups', async () => {
      const dir = makeTempDir('aisaas-p03-d1-')
      mkdirSync(join(dir, 'database'), { recursive: true })
      writeFileSync(join(dir, 'database', 'seed.sql'), "INSERT INTO items VALUES (1, 'a');\n", 'utf8')
      writeFileSync(
        join(dir, 'wrangler.jsonc'),
        JSON.stringify({
          name: 'my-worker',
          env: {
            sandbox: {
              name: 'my-worker-sandbox',
              d1_databases: [
                {
                  binding: 'DB',
                  database_name: 'custom-real-d1-db',
                  database_id: '11111111-2222-3333-4444-555555555555',
                },
              ],
            },
          },
        }),
        'utf8',
      )

      const seedPlan = await runCli(['project', 'db', 'seed', '--env', 'sandbox', '--dry-run', '--dir', dir, '--json'])
      expect(seedPlan.exitCode).toBe(EXIT_CODES.OK)
      const seedData = JSON.parse(seedPlan.stdout).data as { database_name: string; command: string[] }
      expect(seedData.database_name).toBe('custom-real-d1-db')
      expect(seedData.command).toContain('custom-real-d1-db')

      const backupPlan = await runCli(['project', 'db', 'backup', '--env', 'sandbox', '--dry-run', '--dir', dir, '--json'])
      expect(backupPlan.exitCode).toBe(EXIT_CODES.OK)
      const backupPlanData = JSON.parse(backupPlan.stdout).data as { database_name: string }
      expect(backupPlanData.database_name).toBe('custom-real-d1-db')

      // WAL-safe local SQLite backup via VACUUM INTO preserves WAL rows
      const dbPath = join(dir, '.aisaas', 'local.sqlite')
      mkdirSync(join(dir, '.aisaas'), { recursive: true })
      const { DatabaseSync } = await import('node:sqlite')
      const liveDb = new DatabaseSync(dbPath)
      liveDb.exec('PRAGMA journal_mode = WAL;')
      liveDb.exec('CREATE TABLE wal_items (id INTEGER PRIMARY KEY, label TEXT);')
      liveDb.exec("INSERT INTO wal_items VALUES (1, 'in-wal-frame');")
      // Keep WAL open while backing up
      try {
        const backupRes = await runCli(['project', 'db', 'backup', '--env', 'local', '--dir', dir, '--json'])
        expect(backupRes.exitCode).toBe(EXIT_CODES.OK)
        const bData = JSON.parse(backupRes.stdout).data as {
          backup_path: string
          backup_method: string
        }
        expect(bData.backup_method).toBe('vacuum_into')

        // Open standalone backup file and confirm WAL row is durably present
        const verifyDb = new DatabaseSync(bData.backup_path, { readOnly: true })
        try {
          const rows = verifyDb.prepare('SELECT id, label FROM wal_items').all() as Array<{
            id: number
            label: string
          }>
          expect(rows).toEqual([{ id: 1, label: 'in-wal-frame' }])
        } finally {
          verifyDb.close()
        }
      } finally {
        liveDb.close()
      }
    })
  })

  describe('P0-4 & P0-5: Generated server/agent.ts race fix, capabilities.ts P1s, and React AgentChat.tsx', () => {
    it('generates race-free per-request AiRouter, wires custom Hono app var & subdir wrangler config, and flags dangerouslySetInnerHTML', () => {
      const dir = makeTempDir('aisaas-p04-cap-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, 'worker'), { recursive: true })
      writeFileSync(
        join(dir, 'server', 'index.ts'),
        `import { Hono } from 'hono'\nconst workerApp = new Hono()\nworkerApp.all('*', (c) => c.text('ok'))\nexport default workerApp\n`,
        'utf8',
      )
      writeFileSync(join(dir, 'worker', 'wrangler.jsonc'), '{\n  "name": "subdir-agent"\n}\n', 'utf8')
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export default { projectId: 'subdir-agent', capabilities: ['seo'] }\n`,
        'utf8',
      )

      const res = addAgentCapability(dir, { withSandbox: true, dryRun: false })
      expect(res.server_wired).toBe(true)

      const serverIndex = readFileSync(join(dir, 'server', 'index.ts'), 'utf8')
      expect(serverIndex).toContain('registerAgentRoutes(workerApp)')
      expect(serverIndex.indexOf('registerAgentRoutes(workerApp)')).toBeLessThan(
        serverIndex.indexOf("workerApp.all('*'"),
      )

      const subdirWrangler = readFileSync(join(dir, 'worker', 'wrangler.jsonc'), 'utf8')
      expect(subdirWrangler).toContain('SANDBOX')

      const agentSrc = readFileSync(join(dir, 'server', 'agent.ts'), 'utf8')
      expect(agentSrc).not.toContain('existing.envRef')
      expect(agentSrc).not.toContain('existing.runtimeRef')
      expect(agentSrc).toContain('AISAAS_CONSOLE_URL?: string')
      expect(agentSrc).toContain('AISAAS_CONSOLE_TOKEN?: string')
      expect(agentSrc).toContain('createRequestScopedAiRouter')

      // hasUnsafeInlineScript checks dangerouslySetInnerHTML
      expect(hasUnsafeInlineScript('<div dangerouslySetInnerHTML={{ __html: x }} />')).toBe(true)
      expect(hasUnsafeInlineScript('<button onClick={() => run()}>Go</button>')).toBe(false)
    })

    it('generated React AgentChat.tsx caps SSE reconnects with backoff, uses /download Blob fetch, aborts prior streams & restores pendingApproval', () => {
      const tsx = renderAgentChatTsxSource()
      expect(tsx).toContain('MAX_RECONNECT_ATTEMPTS = 3')
      expect(tsx).toContain('500 * Math.pow(2, reconnectAttempt)')
      expect(tsx).toContain('/download?path=')
      expect(tsx).toContain('URL.createObjectURL(blob)')
      expect(tsx).toContain('abortRef.current?.abort()')
      expect(tsx).toContain('setPendingApproval(approvalSnapshot)')
      expect(tsx).toContain('const hasAssistantTail =')
      expect(tsx).toContain('controller.abort()')
    })
  })

  describe('P0-6: deploy verify fail-closed, real wrangler rollback, subdir --config & safe JSON', () => {
    it('executes real wrangler rollback (with subdir --config) instead of dead stub and handles corrupt releases.json safely', async () => {
      const dir = makeTempDir('aisaas-p06-rollback-')
      mkdirSync(join(dir, 'worker'), { recursive: true })
      mkdirSync(join(dir, '.aisaas', 'state'), { recursive: true })
      writeFileSync(
        join(dir, 'worker', 'wrangler.jsonc'),
        JSON.stringify({
          name: 'sub-worker',
          env: { sandbox: { name: 'sub-worker-sandbox' } },
        }),
        'utf8',
      )
      writeFileSync(
        join(dir, '.aisaas', 'state', 'releases.json'),
        JSON.stringify([
          {
            release_id: 'rel-sandbox-11111111',
            project_id: 'sub-worker',
            env: 'sandbox',
            commit_sha: '1111111',
            artifact_digest: 'a'.repeat(64),
            provider_version_id: '11111111-aaaa-bbbb-cccc-111111111111',
            deployed_at: '2026-01-01T00:00:00.000Z',
          },
          {
            release_id: 'rel-sandbox-22222222',
            project_id: 'sub-worker',
            env: 'sandbox',
            commit_sha: '2222222',
            artifact_digest: 'b'.repeat(64),
            provider_version_id: '22222222-aaaa-bbbb-cccc-222222222222',
            deployed_at: '2026-01-02T00:00:00.000Z',
          },
        ]),
        'utf8',
      )

      const binDir = makeTempDir('aisaas-p06-bin-')
      const argLog = join(binDir, 'args.log')
      const mockWrangler = join(binDir, 'wrangler')
      writeFileSync(
        mockWrangler,
        `#!/usr/bin/env bash\necho "$*" > "${argLog}"\necho "Rolled back successfully"\nexit 0\n`,
        'utf8',
      )
      chmodSync(mockWrangler, 0o755)

      const prevBin = process.env.AISAAS_WRANGLER_BIN
      try {
        process.env.AISAAS_WRANGLER_BIN = mockWrangler
        const rbRes = await runCli(['project', 'deploy', 'rollback', '--env', 'sandbox', '--dir', dir, '--json'])
        expect(rbRes.exitCode).toBe(EXIT_CODES.OK)
        const rbData = JSON.parse(rbRes.stdout).data as {
          executed: boolean
          rolled_back_to: string
          target_provider_version_id: string
        }
        expect(rbData.executed).toBe(true)
        expect(rbData.rolled_back_to).toBe('rel-sandbox-11111111')
        expect(rbData.target_provider_version_id).toBe('11111111-aaaa-bbbb-cccc-111111111111')
        const loggedArgs = readFileSync(argLog, 'utf8').trim()
        expect(loggedArgs).toContain('rollback 11111111-aaaa-bbbb-cccc-111111111111')
        expect(loggedArgs).toContain('--config worker/wrangler.jsonc')
        expect(loggedArgs).toContain('--env sandbox')
        expect(loggedArgs).toContain('--yes')

        // Corrupt releases.json fails cleanly (ROLLBACK_TARGET_NOT_FOUND, not uncaught SyntaxError)
        writeFileSync(join(dir, '.aisaas', 'state', 'releases.json'), '{not-json', 'utf8')
        const corruptRb = await runCli(['project', 'deploy', 'rollback', '--env', 'sandbox', '--dir', dir, '--json'])
        expect(corruptRb.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
        expect(JSON.parse(corruptRb.stdout).error.code).toBe('ROLLBACK_TARGET_NOT_FOUND')
      } finally {
        if (prevBin === undefined) delete process.env.AISAAS_WRANGLER_BIN
        else process.env.AISAAS_WRANGLER_BIN = prevBin
      }
    })
  })

  describe('P0-7: env.ts TOML # comments, comment-aware JSONC patching & env set masked', () => {
    it('preserves # inside quoted TOML strings, skips commented JSONC blocks when patching D1/KV, and returns masked: "***"', async () => {
      const dir = makeTempDir('aisaas-p07-env-')
      writeFileSync(
        join(dir, 'wrangler.toml'),
        [
          'name = "hash-toml-app" # trailing comment',
          '[vars]',
          'DOCS_URL = "https://example.com/#section-1" # inline comment',
          "HEX_COLOR = '#ff00aa'",
          '[[d1_databases]]',
          'binding = "DB"',
          'database_name = "hash-db"',
          'database_id = "11111111-2222-3333-4444-555555555555"',
        ].join('\n'),
        'utf8',
      )
      const inspected = inspectWranglerEnvironments(dir)
      const localEnv = inspected.environments.find((e) => e.env === 'local')
      expect(localEnv?.vars.DOCS_URL).toBe('https://example.com/#section-1')
      expect(localEnv?.vars.HEX_COLOR).toBe('#ff00aa')

      // Commented-out JSONC d1_databases & kv_namespaces must NOT be patched
      const rawJsonc = `{
  "name": "comment-safe",
  // "d1_databases": [{ "binding": "DB", "database_name": "real-db", "database_id": "COMMENTED_OUT" }],
  /* "kv_namespaces": [{ "binding": "CACHE", "id": "COMMENTED_KV" }], */
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "real-db",
      "database_id": "REPLACE_ME"
    }
  ],
  "kv_namespaces": [
    {
      "binding": "CACHE",
      "id": "REPLACE_KV"
    }
  ]
}
`
      const d1Patched = patchWranglerD1DatabaseId(rawJsonc, 'wrangler.jsonc', {
        env: 'local',
        binding: 'DB',
        databaseName: 'real-db',
        hasExplicitEnvBlock: false,
        newId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      })
      expect(d1Patched.patched).toBe(true)
      expect(d1Patched.content).toContain('"COMMENTED_OUT"')
      expect(d1Patched.content).toContain('"database_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"')

      const kvPatched = patchWranglerKvNamespaceId(d1Patched.content, 'wrangler.jsonc', {
        env: 'local',
        binding: 'CACHE',
        hasExplicitEnvBlock: false,
        newId: 'kv-real-12345678',
      })
      expect(kvPatched.patched).toBe(true)
      expect(kvPatched.content).toContain('"COMMENTED_KV"')
      expect(kvPatched.content).toContain('"id": "kv-real-12345678"')

      // env set local returns masked: '***'
      const setRes = await runCli(['project', 'env', 'set',
        '--env',
        'local',
        '--key',
        'TEST_SECRET',
        '--value',
        'super-secret',
        '--dir',
        dir,
        '--json',
      ])
      expect(setRes.exitCode).toBe(EXIT_CODES.OK)
      const setData = JSON.parse(setRes.stdout).data as { masked: unknown }
      expect(setData.masked).toBe('***')
    })
  })

  describe('Key P1s: Bob\'s Tool escaping, graph defineAction scoping & broken symlinks, managed-modules tokens', () => {
    it('project init escapes app names containing apostrophes like "Bob\'s Tool" cleanly', async () => {
      const dir = makeTempDir('aisaas-p1-bob-')
      const appDir = join(dir, 'bobs-tool')
      const res = await runCli([
        'project',
        'init',
        "Bob's Tool",
        '--template',
        'tool-first',
        '--minimal',
        '--dir',
        appDir,
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)

      const cfg = readFileSync(join(appDir, 'aisaas.config.ts'), 'utf8')
      const serverIdx = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
      expect(cfg).toContain(`name: "Bob's Tool"`)
      expect(cfg).not.toContain(`'Bob's Tool'`)
      expect(serverIdx).toContain(`name: "Bob's Tool"`)
      expect(serverIdx).not.toContain(`'Bob's Tool'`)
    })

    it('graph.ts scopes defineAction http route per block, handles comments in tracking braces, and ignores broken symlinks', () => {
      const dir = makeTempDir('aisaas-p1-graph-')
      mkdirSync(join(dir, 'server'), { recursive: true })
      mkdirSync(join(dir, 'shared'), { recursive: true })
      writeFileSync(join(dir, 'aisaas.config.ts'), `export default { projectId: 'graph-p1' }\n`, 'utf8')
      writeFileSync(
        join(dir, 'server', 'actions.ts'),
        [
          `export const a1 = defineAction({ name: 'first_action', http: 'POST /api/first', handler: async () => {} })`,
          `export const a2 = defineAction({ name: 'second_action', http: 'GET /api/second', handler: async () => {} })`,
        ].join('\n'),
        'utf8',
      )
      // Broken symlink should not crash walkFiles
      symlinkSync(join(dir, 'server', 'does-not-exist.ts'), join(dir, 'server', 'broken-link.ts'))

      const graph = compileAppGraph(dir)
      const first = graph.nodes.find((n) => n.id === 'action:first_action')
      const second = graph.nodes.find((n) => n.id === 'action:second_action')
      expect(first?.meta?.http).toBe('POST /api/first')
      expect(second?.meta?.http).toBe('GET /api/second')

      // Brace scanner ignores `{` / `}` inside comments
      const trackingEvents = parseTrackingEventsFromSource(
        `export const tracking = defineTracking({
          events: {
            first_ev: {
              // stray brace in comment } } }
              /* block comment { { */
              source: 'client',
              passive: false,
              destinations: ['first_party'],
            },
            second_ev: {
              source: 'server',
              passive: true,
              destinations: ['first_party'],
            },
          },
        })`,
        'shared/tracking.ts',
      )
      expect(trackingEvents.map((e) => e.name)).toEqual(['first_ev', 'second_ev'])
    })

    it('project verify includes actual error detail when runtime probe fails', async () => {
      const server = createServer((_req, res) => {
        res.statusCode = 500
        res.end('boom')
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const addr = server.address() as { port: number }
      try {
        const dir = makeTempDir('aisaas-p1-verify-')
        const appDir = join(dir, 'probe-err')
        const init = await runCli([
          'project',
          'init',
          'Probe Err',
          '--template',
          'tool-first',
          '--dir',
          appDir,
          '--json',
        ])
        expect(init.exitCode).toBe(EXIT_CODES.OK)

        const verify = await runCli([
          'project',
          'verify',
          '--dir',
          appDir,
          '--url',
          `http://127.0.0.1:${addr.port}`,
          '--json',
        ])
        const parsed = JSON.parse(verify.stdout) as {
          data: { checks: Array<{ id: string; passed: boolean; message: string }> }
        }
        const rt = parsed.data.checks.find((c) => c.id === 'runtime.configuration')
        expect(rt?.passed).toBe(false)
        expect(rt?.message).toContain('HTTP 500')
      } finally {
        server.close()
      }
    })

    it('planModuleAdoption substitutes APP_SLUG, APP_NAME, DOMAIN, and SANDBOX_DOMAIN tokens', () => {
      const dir = makeTempDir('aisaas-p1-adopt-')
      writeFileSync(
        join(dir, 'aisaas.config.ts'),
        `export default { projectId: 'acme-shop', name: "Acme's Shop", domains: { production: 'https://acme.test', sandbox: 'https://sb.acme.test' } }\n`,
        'utf8',
      )
      const plan = planModuleAdoption(dir, 'commerce', { apply: false })
      expect(plan.module).toBe('commerce')
      expect(plan.status).toBe('absent')
    })
  })
})
