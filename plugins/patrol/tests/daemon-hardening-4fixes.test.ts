import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildAgyDaemonInvocation,
  cleanupIsolatedWorktree,
  DEFAULT_CLI_REBUILD_TIMEOUT_MS,
  DEFAULT_ORPHAN_WORKTREE_MAX_AGE_MS,
  DEFAULT_ORPHAN_WORKTREE_SWEEP_INTERVAL_MS,
  DEFAULT_SKILL_SYNC_TIMEOUT_MS,
  DEFAULT_SMOKE_URL,
  getActiveWorktreePaths,
  maybeSweepOrphanWorktrees,
  prepareIsolatedWorktree,
  resetOrphanWorktreeSweepThrottle,
  resolveProjectLocalDir,
  runGlobalSkillSyncFromRepo,
  sweepOrphanWorktrees,
  syncMainRepoAfterWorktreePush,
} from '../src/cli-daemon.js'
import {
  DashboardHttpClient,
  DashboardHttpError,
  DEFAULT_HTTP_RETRY_DELAYS_MS,
} from '../src/dashboard-http-client.js'

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

describe('Patrol Daemon 4-point hardening', () => {
  beforeEach(() => {
    resetOrphanWorktreeSweepThrottle()
  })

  describe('1. Post-worktree main-repo sync + CLI rebuild', () => {
    it('runs git pull --ff-only on a clean non-platform repo without triggering CLI rebuild', async () => {
      const gitCalls: string[][] = []
      let headReads = 0
      const runBuild = vi.fn(async () => ({ ok: true, stdout: '', stderr: '' }))
      const logs: string[] = []

      const res = await syncMainRepoAfterWorktreePush(
        { mainRepoPath: '/mock/repos/launch-lens', projectId: 'anglecue' },
        {
          exists: () => true,
          runGit: async (args) => {
            gitCalls.push(args)
            if (args.includes('status')) return { ok: true, stdout: '', stderr: '' }
            if (args.includes('rev-parse')) {
              headReads += 1
              return { ok: true, stdout: headReads === 1 ? 'aaaa1111' : 'bbbb2222', stderr: '' }
            }
            if (args.includes('pull')) return { ok: true, stdout: 'Fast-forward', stderr: '' }
            return { ok: true, stdout: '', stderr: '' }
          },
          runBuild,
          log: (m) => logs.push(m),
        },
      )

      expect(res).toMatchObject({
        synced: true,
        prevHead: 'aaaa1111',
        newHead: 'bbbb2222',
        headAdvanced: true,
        cliRebuilt: false,
      })
      expect(gitCalls).toEqual([
        ['-C', '/mock/repos/launch-lens', 'status', '--porcelain'],
        ['-C', '/mock/repos/launch-lens', 'rev-parse', 'HEAD'],
        ['-C', '/mock/repos/launch-lens', 'pull', '--ff-only'],
        ['-C', '/mock/repos/launch-lens', 'rev-parse', 'HEAD'],
      ])
      expect(runBuild).not.toHaveBeenCalled()
    })

    it('skips git pull when parent main repo working tree is dirty', async () => {
      const gitCalls: string[][] = []
      const runBuild = vi.fn(async () => ({ ok: true, stdout: '', stderr: '' }))

      const res = await syncMainRepoAfterWorktreePush(
        { mainRepoPath: '/mock/repos/aisaas', projectId: '_platform' },
        {
          exists: () => true,
          runGit: async (args) => {
            gitCalls.push(args)
            return { ok: true, stdout: ' M packages/cli/src/index.ts', stderr: '' }
          },
          runBuild,
          log: () => {},
        },
      )

      expect(res).toMatchObject({
        synced: false,
        skippedReason: 'dirty_working_tree',
        headAdvanced: false,
        cliRebuilt: false,
      })
      expect(gitCalls).toHaveLength(1)
      expect(runBuild).not.toHaveBeenCalled()
    })

    it('is non-fatal and logs warning when git pull --ff-only fails', async () => {
      const logs: string[] = []
      const runBuild = vi.fn(async () => ({ ok: true, stdout: '', stderr: '' }))

      const res = await syncMainRepoAfterWorktreePush(
        { mainRepoPath: '/mock/repos/aisaas', projectId: '_platform' },
        {
          exists: () => true,
          runGit: async (args) => {
            if (args.includes('status')) return { ok: true, stdout: '', stderr: '' }
            if (args.includes('rev-parse')) return { ok: true, stdout: 'aaaa1111', stderr: '' }
            if (args.includes('pull')) {
              return { ok: false, stdout: '', stderr: 'fatal: Not possible to fast-forward, aborting.' }
            }
            return { ok: true, stdout: '', stderr: '' }
          },
          runBuild,
          log: (m) => logs.push(m),
        },
      )

      expect(res.synced).toBe(false)
      expect(res.headAdvanced).toBe(false)
      expect(res.cliRebuilt).toBe(false)
      expect(res.error).toContain('Not possible to fast-forward')
      expect(logs.some((l) => l.includes('git pull --ff-only failed'))).toBe(true)
      expect(runBuild).not.toHaveBeenCalled()
    })

    it('runs pnpm -r build (180s timeout) when aisaas repo HEAD advances and stays non-fatal on build failure', async () => {
      const logs: string[] = []
      let headReads = 0
      const buildCalls: Array<{ repoDir: string; timeoutMs: number }> = []

      const okRes = await syncMainRepoAfterWorktreePush(
        { mainRepoPath: '/mock/repos/aisaas', projectId: '_platform' },
        {
          exists: () => true,
          runGit: async (args) => {
            if (args.includes('status')) return { ok: true, stdout: '', stderr: '' }
            if (args.includes('rev-parse')) {
              headReads += 1
              return { ok: true, stdout: headReads === 1 ? '1111aaa' : '2222bbb', stderr: '' }
            }
            return { ok: true, stdout: '', stderr: '' }
          },
          runBuild: async (repoDir, timeoutMs) => {
            buildCalls.push({ repoDir, timeoutMs })
            return { ok: true, stdout: 'build ok', stderr: '' }
          },
          log: (m) => logs.push(m),
        },
      )

      expect(okRes).toMatchObject({
        synced: true,
        headAdvanced: true,
        cliRebuilt: true,
        cliBuildOk: true,
      })
      expect(buildCalls).toEqual([
        { repoDir: '/mock/repos/aisaas', timeoutMs: DEFAULT_CLI_REBUILD_TIMEOUT_MS },
      ])
      expect(DEFAULT_CLI_REBUILD_TIMEOUT_MS).toBe(180_000)
      expect(logs.some((l) => l.includes('CLI rebuild succeeded'))).toBe(true)

      // When HEAD did NOT advance, build must be skipped
      const noAdvanceBuild = vi.fn(async () => ({ ok: true, stdout: '', stderr: '' }))
      const sameRes = await syncMainRepoAfterWorktreePush(
        { mainRepoPath: '/mock/repos/aisaas', projectId: '_platform' },
        {
          exists: () => true,
          runGit: async (args) => {
            if (args.includes('status')) return { ok: true, stdout: '', stderr: '' }
            if (args.includes('rev-parse')) return { ok: true, stdout: '2222bbb', stderr: '' }
            return { ok: true, stdout: 'Already up to date.', stderr: '' }
          },
          runBuild: noAdvanceBuild,
          log: () => {},
        },
      )
      expect(sameRes.headAdvanced).toBe(false)
      expect(sameRes.cliRebuilt).toBe(false)
      expect(noAdvanceBuild).not.toHaveBeenCalled()

      // Non-fatal on build error
      let failHeadReads = 0
      const failLogs: string[] = []
      const failRes = await syncMainRepoAfterWorktreePush(
        { mainRepoPath: '/mock/repos/aisaas', projectId: 'aisaaskit' },
        {
          exists: () => true,
          runGit: async (args) => {
            if (args.includes('status')) return { ok: true, stdout: '', stderr: '' }
            if (args.includes('rev-parse')) {
              failHeadReads += 1
              return { ok: true, stdout: failHeadReads === 1 ? '2222bbb' : '3333ccc', stderr: '' }
            }
            return { ok: true, stdout: '', stderr: '' }
          },
          runBuild: async () => ({ ok: false, stdout: '', stderr: 'tsc compile failed' }),
          log: (m) => failLogs.push(m),
        },
      )
      expect(failRes).toMatchObject({
        synced: true,
        headAdvanced: true,
        cliRebuilt: true,
        cliBuildOk: false,
        error: 'tsc compile failed',
      })
      expect(failLogs.some((l) => l.includes('CLI rebuild failed'))).toBe(true)

      // aisaas-dashboard under _platform must NOT trigger CLI rebuild
      let dashHeadReads = 0
      const dashBuild = vi.fn(async () => ({ ok: true, stdout: '', stderr: '' }))
      const dashRes = await syncMainRepoAfterWorktreePush(
        { mainRepoPath: '/mock/repos/aisaas-dashboard', projectId: '_platform' },
        {
          exists: () => true,
          runGit: async (args) => {
            if (args.includes('status')) return { ok: true, stdout: '', stderr: '' }
            if (args.includes('rev-parse')) {
              dashHeadReads += 1
              return { ok: true, stdout: dashHeadReads === 1 ? 'aaa1' : 'bbb2', stderr: '' }
            }
            return { ok: true, stdout: '', stderr: '' }
          },
          runBuild: dashBuild,
          log: () => {},
        },
      )
      expect(dashRes.headAdvanced).toBe(true)
      expect(dashRes.cliRebuilt).toBe(false)
      expect(dashBuild).not.toHaveBeenCalled()
    })

    it('syncs global agent skills immediately after aisaas CLI rebuild and stays non-fatal on sync error', async () => {
      const logs: string[] = []
      const skillCalls: Array<{ repoDir: string; timeoutMs: number }> = []
      let headReads = 0

      const okRes = await syncMainRepoAfterWorktreePush(
        { mainRepoPath: '/mock/repos/aisaas', projectId: '_platform' },
        {
          exists: () => true,
          runGit: async (args) => {
            if (args.includes('status')) return { ok: true, stdout: '', stderr: '' }
            if (args.includes('rev-parse')) {
              headReads += 1
              return { ok: true, stdout: headReads === 1 ? 'aaaa111' : 'bbbb222', stderr: '' }
            }
            return { ok: true, stdout: '', stderr: '' }
          },
          runBuild: async () => ({ ok: true, stdout: 'build ok', stderr: '' }),
          runSkillSync: async (repoDir, timeoutMs) => {
            skillCalls.push({ repoDir, timeoutMs })
            return {
              ok: true,
              stdout: JSON.stringify({
                ok: true,
                data: { installed_count: 24, unchanged_count: 60, pruned_legacy_count: 0 },
              }),
              stderr: '',
            }
          },
          log: (m) => logs.push(m),
        },
      )

      expect(okRes).toMatchObject({
        synced: true,
        headAdvanced: true,
        cliRebuilt: true,
        cliBuildOk: true,
        skillsSynced: true,
        skillsSyncOk: true,
      })
      expect(skillCalls).toEqual([
        { repoDir: '/mock/repos/aisaas', timeoutMs: DEFAULT_SKILL_SYNC_TIMEOUT_MS },
      ])
      expect(
        logs.some((l) => l.includes('global skills sync succeeded') && l.includes('updated=24')),
      ).toBe(true)

      // When CLI build fails, global skill sync must NOT run
      let buildFailReads = 0
      const skippedSkillSync = vi.fn(async () => ({ ok: true, stdout: '', stderr: '' }))
      const buildFailRes = await syncMainRepoAfterWorktreePush(
        { mainRepoPath: '/mock/repos/aisaas', projectId: '_platform' },
        {
          exists: () => true,
          runGit: async (args) => {
            if (args.includes('status')) return { ok: true, stdout: '', stderr: '' }
            if (args.includes('rev-parse')) {
              buildFailReads += 1
              return { ok: true, stdout: buildFailReads === 1 ? 'bbbb222' : 'cccc333', stderr: '' }
            }
            return { ok: true, stdout: '', stderr: '' }
          },
          runBuild: async () => ({ ok: false, stdout: '', stderr: 'build failed' }),
          runSkillSync: skippedSkillSync,
          log: () => {},
        },
      )
      expect(buildFailRes.cliBuildOk).toBe(false)
      expect(buildFailRes.skillsSynced).toBeUndefined()
      expect(skippedSkillSync).not.toHaveBeenCalled()

      // Non-fatal on global skill sync error
      let syncFailReads = 0
      const syncFailLogs: string[] = []
      const syncFailRes = await syncMainRepoAfterWorktreePush(
        { mainRepoPath: '/mock/repos/aisaas', projectId: '_platform' },
        {
          exists: () => true,
          runGit: async (args) => {
            if (args.includes('status')) return { ok: true, stdout: '', stderr: '' }
            if (args.includes('rev-parse')) {
              syncFailReads += 1
              return { ok: true, stdout: syncFailReads === 1 ? 'cccc333' : 'dddd444', stderr: '' }
            }
            return { ok: true, stdout: '', stderr: '' }
          },
          runBuild: async () => ({ ok: true, stdout: 'build ok', stderr: '' }),
          runSkillSync: async () => ({ ok: false, stdout: '', stderr: 'EACCES skills dir' }),
          log: (m) => syncFailLogs.push(m),
        },
      )
      expect(syncFailRes).toMatchObject({
        synced: true,
        cliRebuilt: true,
        cliBuildOk: true,
        skillsSynced: true,
        skillsSyncOk: false,
        error: 'EACCES skills dir',
      })
      expect(syncFailLogs.some((l) => l.includes('global skills sync failed'))).toBe(true)
    })
  })

  describe('2. _console repository routing & worktree isolation', () => {
    it('routes _console to aisaas-dashboard while preserving allowPlatformRepoAutoResolve test isolation', () => {
      const root = mkdtempSync(join(tmpdir(), 'patrol-console-route-'))
      try {
        const aisaasDir = join(root, 'aisaas')
        const dashDir = join(root, 'aisaas-dashboard')
        mkdirSync(aisaasDir, { recursive: true })
        mkdirSync(dashDir, { recursive: true })

        expect(
          resolveProjectLocalDir('_console', {
            reposRootDir: root,
            appsConfigPath: join(root, 'missing-apps.json'),
          }),
        ).toBe(dashDir)

        expect(
          resolveProjectLocalDir('_platform', {
            reposRootDir: root,
            appsConfigPath: join(root, 'missing-apps.json'),
          }),
        ).toBe(aisaasDir)

        // With inMemoryStore=true and no explicit reposRootDir, never auto-probe default host repos directory
        expect(
          resolveProjectLocalDir('_console', {
            inMemoryStore: true,
            appsConfigPath: join(root, 'missing-apps.json'),
          }),
        ).toBeUndefined()

        // Explicit reposRootDir still works under inMemoryStore=true (matches allowPlatformRepoAutoResolve contract)
        expect(
          resolveProjectLocalDir('_console', {
            inMemoryStore: true,
            reposRootDir: root,
            appsConfigPath: join(root, 'missing-apps.json'),
          }),
        ).toBe(dashDir)

        // buildAgyDaemonInvocation omits default demo smokeUrl for _console unless explicitly provided
        const inv = buildAgyDaemonInvocation({
          item: {
            item_id: 'item-console-1',
            project_id: '_console',
            env: 'production',
            kind: 'bug',
            title: 'Fix D1 retry in console API',
            summary: '',
            severity: 'P1',
            autonomy_level: 'A2',
            status: 'ready',
            dispatchable: true,
            payload: { action_kind: 'sandbox_repair' },
          },
          autonomy: 'A2',
          smokeUrl: DEFAULT_SMOKE_URL,
          workdir: dashDir,
        })
        expect(inv.allowed).toBe(true)
        if (inv.allowed) {
          expect(inv.prompt).not.toContain(DEFAULT_SMOKE_URL)
          expect(inv.cwd).toBe(dashDir)
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('creates and cleans up an isolated worktree for _console repo and tracks activeWorktreePaths', async () => {
      const root = mkdtempSync(join(tmpdir(), 'patrol-console-wt-'))
      try {
        const dashDir = join(root, 'aisaas-dashboard')
        const wtBase = join(root, 'wt-base')
        mkdirSync(dashDir, { recursive: true })
        mkdirSync(wtBase, { recursive: true })

        gitSync(dashDir, ['init', '-b', 'main'])
        gitSync(dashDir, ['config', 'user.email', 'test@example.com'])
        gitSync(dashDir, ['config', 'user.name', 'Test'])
        writeFileSync(join(dashDir, 'README.md'), '# console\n')
        gitSync(dashDir, ['add', 'README.md'])
        gitSync(dashDir, ['commit', '-m', 'init'])

        const resolved = resolveProjectLocalDir('_console', {
          reposRootDir: root,
          appsConfigPath: join(root, 'none.json'),
        })
        expect(resolved).toBe(dashDir)

        const handle = await prepareIsolatedWorktree({
          workdir: resolved!,
          ticketId: 'TK-console-42',
          baseDir: wtBase,
        })
        expect(handle).not.toBeNull()
        expect(handle!.mainRepoPath).toBe(dashDir)
        expect(getActiveWorktreePaths().has(resolve(handle!.worktreePath))).toBe(true)

        await cleanupIsolatedWorktree(handle, {
          ticketId: 'TK-console-42',
          baseDir: wtBase,
        })
        expect(getActiveWorktreePaths().has(resolve(handle!.worktreePath))).toBe(false)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  describe('3. HTTP 5xx exponential backoff retry in DashboardHttpClient', () => {
    it('retries transient 500/502/503/504 up to 3 times with 500ms -> 1500ms -> 3000ms backoff and succeeds', async () => {
      expect(DEFAULT_HTTP_RETRY_DELAYS_MS).toEqual([500, 1500, 3000])

      const sleeps: number[] = []
      let attempts = 0
      const statuses = [500, 502, 503, 200]

      const client = new DashboardHttpClient({
        baseUrl: 'https://console.example.test',
        token: 'tok-retry-test',
        sleepFn: async (ms) => {
          sleeps.push(ms)
        },
        fetchFn: async () => {
          const status = statuses[attempts] ?? 200
          attempts += 1
          if (status !== 200) {
            return new Response(JSON.stringify({ error: 'D1_7403_OVERLOADED' }), {
              status,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response(
            JSON.stringify({ ok: true, updated_instances: 2, updated_quota_groups: 1 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
      })

      const res = await client.pushAgentsSnapshot({
        runner_id: 'runner-01',
        quota_groups: [{ quota_group_id: 'qg-1', max_parallel: 2 }],
        instances: [
          {
            agent_id: 'agent-1',
            model_profile_id: 'gemini-4-neon-medium',
            quota_group_id: 'qg-1',
          },
        ],
      })

      expect(res.ok).toBe(true)
      expect(res.updated_instances).toBe(2)
      expect(attempts).toBe(4)
      expect(sleeps).toEqual([500, 1500, 3000])
    })

    it('retries transient network timeouts and throws OFFLINE after exhausting 3 retries', async () => {
      const sleeps: number[] = []
      let attempts = 0

      const client = new DashboardHttpClient({
        baseUrl: 'https://console.example.test',
        token: 'tok-timeout-test',
        sleepFn: async (ms) => {
          sleeps.push(ms)
        },
        fetchFn: async () => {
          attempts += 1
          if (attempts <= 2) {
            const err = new Error('The operation was aborted due to timeout')
            err.name = 'TimeoutError'
            throw err
          }
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      })

      const items = await client.listDispatchableActionItems()
      expect(items).toEqual([])
      expect(attempts).toBe(3)
      expect(sleeps).toEqual([500, 1500])

      // Persistent 504 exhausts all 3 retries and surfaces HTTP_ERROR
      const exhaustSleeps: number[] = []
      let exhaustAttempts = 0
      const failingClient = new DashboardHttpClient({
        baseUrl: 'https://console.example.test',
        token: 'tok-504-test',
        sleepFn: async (ms) => {
          exhaustSleeps.push(ms)
        },
        fetchFn: async () => {
          exhaustAttempts += 1
          return new Response(JSON.stringify({ error: 'gateway_timeout' }), {
            status: 504,
            headers: { 'content-type': 'application/json' },
          })
        },
      })

      await expect(failingClient.listDispatchableActionItems()).rejects.toMatchObject({
        name: 'DashboardHttpError',
        code: 'HTTP_ERROR',
        status: 504,
      })
      expect(exhaustAttempts).toBe(4)
      expect(exhaustSleeps).toEqual([500, 1500, 3000])
    })

    it('does NOT retry non-retryable 401/403/404/409 responses', async () => {
      const sleeps: number[] = []
      let calls401 = 0
      const unauthClient = new DashboardHttpClient({
        baseUrl: 'https://console.example.test',
        token: 'bad-tok',
        sleepFn: async (ms) => {
          sleeps.push(ms)
        },
        fetchFn: async () => {
          calls401 += 1
          return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })
        },
      })

      await expect(unauthClient.listDispatchableActionItems()).rejects.toBeInstanceOf(
        DashboardHttpError,
      )
      expect(calls401).toBe(1)
      expect(sleeps).toEqual([])

      let calls409 = 0
      const conflictClient = new DashboardHttpClient({
        baseUrl: 'https://console.example.test',
        token: 'tok',
        sleepFn: async (ms) => {
          sleeps.push(ms)
        },
        fetchFn: async () => {
          calls409 += 1
          return new Response(JSON.stringify({ error: 'already_claimed' }), { status: 409 })
        },
      })

      const claimRes = await conflictClient.claimTicket('TK-1', { runner_id: 'r1' })
      expect(claimRes.ok).toBe(false)
      expect(calls409).toBe(1)
      expect(sleeps).toEqual([])
    })
  })

  describe('4. Orphan worktree GC', () => {
    it('removes wt-* directories older than 6h unless active, skips recent and non-wt entries, and prunes known repos', async () => {
      expect(DEFAULT_ORPHAN_WORKTREE_MAX_AGE_MS).toBe(6 * 60 * 60 * 1000)
      expect(DEFAULT_ORPHAN_WORKTREE_SWEEP_INTERVAL_MS).toBe(60 * 60 * 1000)

      const nowMs = Date.UTC(2026, 11, 25, 18, 0, 0)
      const sevenHoursAgo = nowMs - 7 * 60 * 60 * 1000
      const twoHoursAgo = nowMs - 2 * 60 * 60 * 1000

      const removedPaths: string[] = []
      const gitCalls: string[][] = []
      const logs: string[] = []

      const worktreeRoot = '/mock/var/tmp'
      const activePath = resolve(worktreeRoot, 'wt-tk-active-old')
      const stalePath = resolve(worktreeRoot, 'wt-tk-orphan-1')
      const recentPath = resolve(worktreeRoot, 'wt-tk-recent-2')

      const mtimes = new Map<string, number>([
        [activePath, sevenHoursAgo],
        [stalePath, sevenHoursAgo],
        [recentPath, twoHoursAgo],
      ])

      const res = await sweepOrphanWorktrees(
        {
          worktreeRoot,
          nowMs,
          activeWorktrees: new Set([activePath]),
          knownRepoDirs: ['/mock/repos/aisaas', '/mock/repos/aisaas-dashboard'],
        },
        {
          exists: () => true,
          readdir: () => [
            { name: 'wt-tk-active-old', isDirectory: () => true },
            { name: 'wt-tk-orphan-1', isDirectory: () => true },
            { name: 'wt-tk-recent-2', isDirectory: () => true },
            { name: 'wt-file-not-dir', isDirectory: () => false },
            { name: 'unrelated-dir', isDirectory: () => true },
          ],
          statMtimeMs: (p) => mtimes.get(p) ?? nowMs,
          rm: (p) => removedPaths.push(p),
          runGit: async (args) => {
            gitCalls.push(args)
            return { ok: true, stdout: '', stderr: '' }
          },
          log: (m) => logs.push(m),
        },
      )

      expect(res.scanned).toBe(3)
      expect(res.removed).toEqual([stalePath])
      expect(removedPaths).toEqual([stalePath])
      expect(res.skippedActive).toEqual([activePath])
      expect(res.skippedRecent).toEqual([recentPath])
      expect(res.prunedRepos).toEqual([
        resolve('/mock/repos/aisaas'),
        resolve('/mock/repos/aisaas-dashboard'),
      ])
      expect(gitCalls).toEqual([
        ['-C', resolve('/mock/repos/aisaas'), 'worktree', 'prune'],
        ['-C', resolve('/mock/repos/aisaas-dashboard'), 'worktree', 'prune'],
      ])
      expect(res.errors).toEqual([])
      expect(logs.some((l) => l.includes('orphan worktree GC: removed=1'))).toBe(true)
    })

    it('throttles idle sweeps to once per hour unless forced', async () => {
      const t0 = Date.UTC(2026, 11, 25, 12, 0, 0)
      const readdir = vi.fn(() => [])

      const first = await maybeSweepOrphanWorktrees(
        { worktreeRoot: '/mock/var/tmp', nowMs: t0, knownRepoDirs: [] },
        { exists: () => true, readdir, log: () => {} },
      )
      expect(first).not.toBeNull()
      expect(readdir).toHaveBeenCalledTimes(1)

      // 30 minutes later -> throttled (skipped)
      const second = await maybeSweepOrphanWorktrees(
        { worktreeRoot: '/mock/var/tmp', nowMs: t0 + 30 * 60 * 1000, knownRepoDirs: [] },
        { exists: () => true, readdir, log: () => {} },
      )
      expect(second).toBeNull()
      expect(readdir).toHaveBeenCalledTimes(1)

      // 61 minutes later -> runs again
      const third = await maybeSweepOrphanWorktrees(
        { worktreeRoot: '/mock/var/tmp', nowMs: t0 + 61 * 60 * 1000, knownRepoDirs: [] },
        { exists: () => true, readdir, log: () => {} },
      )
      expect(third).not.toBeNull()
      expect(readdir).toHaveBeenCalledTimes(2)

      // Force bypasses throttle
      const forced = await maybeSweepOrphanWorktrees(
        {
          worktreeRoot: '/mock/var/tmp',
          nowMs: t0 + 62 * 60 * 1000,
          knownRepoDirs: [],
          force: true,
        },
        { exists: () => true, readdir, log: () => {} },
      )
      expect(forced).not.toBeNull()
      expect(readdir).toHaveBeenCalledTimes(3)
    })
  })

  describe('5. [P0-8] Safe global skill sync (no default --force) & configurable fallback node_modules symlinks', () => {
    it('omits --force in runGlobalSkillSyncFromRepo by default and only passes --force when AISAAS_PATROL_FORCE_SKILL_SYNC=1', async () => {
      const repoDir = mkdtempSync(join(tmpdir(), 'patrol-skill-sync-'))
      try {
        mkdirSync(join(repoDir, 'packages', 'cli', 'dist'), { recursive: true })
        mkdirSync(join(repoDir, 'skills'), { recursive: true })
        writeFileSync(join(repoDir, 'packages', 'cli', 'dist', 'bin.js'), '// mock cli\n', 'utf8')

        const seenArgs: string[][] = []
        const mockExec = async (_file: string, args: string[]) => {
          seenArgs.push([...args])
          return {
            stdout: JSON.stringify({ ok: true, data: { installed_count: 1, unchanged_count: 13 } }),
            stderr: '',
          }
        }

        // Default: MUST NOT pass --force
        const defaultRes = await runGlobalSkillSyncFromRepo(repoDir, 5_000, {
          envVars: {},
          execFileFn: mockExec,
        })
        expect(defaultRes.ok).toBe(true)
        expect(seenArgs[0]).not.toContain('--force')
        expect(seenArgs[0]).toEqual([
          join(repoDir, 'packages', 'cli', 'dist', 'bin.js'),
          'skill',
          'install',
          '--global',
          '--agent',
          'all',
          '--json',
        ])

        // Explicit opt-in: AISAAS_PATROL_FORCE_SKILL_SYNC=1 -> passes --force
        const forcedRes = await runGlobalSkillSyncFromRepo(repoDir, 5_000, {
          envVars: { AISAAS_PATROL_FORCE_SKILL_SYNC: '1' },
          execFileFn: mockExec,
        })
        expect(forcedRes.ok).toBe(true)
        expect(seenArgs[1]).toContain('--force')
      } finally {
        rmSync(repoDir, { recursive: true, force: true })
      }
    })

    it('reads AISAAS_PATROL_FALLBACK_NODE_MODULES instead of hardcoded personal subdirs when preparing worktrees', async () => {
      const root = mkdtempSync(join(tmpdir(), 'patrol-fallback-nm-'))
      const prevEnv = process.env.AISAAS_PATROL_FALLBACK_NODE_MODULES
      try {
        const originDir = join(root, 'origin.git')
        const repoDir = join(root, 'repo')
        const wtBase = join(root, 'wts')
        mkdirSync(originDir, { recursive: true })
        mkdirSync(repoDir, { recursive: true })
        gitSync(originDir, ['init', '--bare'])
        gitSync(repoDir, ['init', '-b', 'main'])
        gitSync(repoDir, ['config', 'user.email', 'test@aisaaskit.app'])
        gitSync(repoDir, ['config', 'user.name', 'Test'])
        mkdirSync(join(repoDir, 'custom-subapp', 'node_modules', 'pkg-x'), { recursive: true })
        writeFileSync(join(repoDir, 'custom-subapp', 'package.json'), '{"name":"subapp"}\n', 'utf8')
        writeFileSync(
          join(repoDir, 'custom-subapp', 'node_modules', 'pkg-x', 'index.js'),
          'export default 1\n',
          'utf8',
        )
        gitSync(repoDir, ['add', 'custom-subapp/package.json'])
        gitSync(repoDir, ['commit', '-m', 'init'])
        gitSync(repoDir, ['remote', 'add', 'origin', originDir])
        gitSync(repoDir, ['push', '-u', 'origin', 'main'])

        // 1. Default empty AISAAS_PATROL_FALLBACK_NODE_MODULES -> does NOT symlink arbitrary subdir when workdir is repo root
        delete process.env.AISAAS_PATROL_FALLBACK_NODE_MODULES
        const wtDefault = await prepareIsolatedWorktree({
          workdir: repoDir,
          ticketId: 'TK-nm-default',
          baseDir: wtBase,
        })
        expect(existsSync(join(wtDefault.worktreePath, 'custom-subapp', 'node_modules'))).toBe(false)
        await cleanupIsolatedWorktree(wtDefault)

        // 2. Configured AISAAS_PATROL_FALLBACK_NODE_MODULES -> symlinks configured subdir node_modules
        process.env.AISAAS_PATROL_FALLBACK_NODE_MODULES = 'custom-subapp/node_modules:../ignored'
        const wtConfigured = await prepareIsolatedWorktree({
          workdir: repoDir,
          ticketId: 'TK-nm-configured',
          baseDir: wtBase,
        })
        expect(
          lstatSync(join(wtConfigured.worktreePath, 'custom-subapp', 'node_modules')).isSymbolicLink(),
        ).toBe(true)
        await cleanupIsolatedWorktree(wtConfigured)
      } finally {
        if (prevEnv === undefined) delete process.env.AISAAS_PATROL_FALLBACK_NODE_MODULES
        else process.env.AISAAS_PATROL_FALLBACK_NODE_MODULES = prevEnv
        rmSync(root, { recursive: true, force: true })
      }
    })
  })
})
