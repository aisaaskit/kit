import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupEphemeralReadOnlyConfigDir,
  DashboardHttpClient,
  evaluateScopedRepairEvidenceGate,
  formatHostVerifyFailureTail,
  inferPnpmWorkspaceTestFilters,
  runDaemonTick,
} from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join('/var/tmp', prefix))
  tempDirs.push(dir)
  return dir
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function createRepoWithOrigin(): { bareDir: string; repoDir: string } {
  const root = makeTempDir('pkg-b-git-')
  const bareDir = join(root, 'origin.git')
  const repoDir = join(root, 'repo')
  mkdirSync(bareDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  gitSync(bareDir, ['init', '--bare', '-b', 'main'])
  gitSync(repoDir, ['init', '-b', 'main'])
  gitSync(repoDir, ['config', 'user.email', 'test@example.com'])
  gitSync(repoDir, ['config', 'user.name', 'Test Bot'])
  writeFileSync(join(repoDir, 'README.md'), 'initial\n', 'utf8')
  gitSync(repoDir, ['add', 'README.md'])
  gitSync(repoDir, ['commit', '-m', 'chore: init'])
  gitSync(repoDir, ['remote', 'add', 'origin', bareDir])
  gitSync(repoDir, ['push', '-u', 'origin', 'main'])
  return { bareDir, repoDir }
}

interface MockControlOptions {
  tickets?: Array<Record<string, unknown>>
  actionItems?: Array<Record<string, unknown>>
  claimConflictTicketId?: string
}

async function startMockControlServer(opts: MockControlOptions) {
  const tickets = new Map<string, Record<string, unknown>>()
  for (const t of opts.tickets ?? []) {
    tickets.set(String(t.ticket_id), { ...t })
  }
  const actionItems = (opts.actionItems ?? []).map((a) => ({ ...a }))
  const ticketPatches: Array<{ ticketId: string; body: Record<string, unknown> }> = []
  const ticketCloses: Array<{ ticketId: string; body: Record<string, unknown> }> = []

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      const method = req.method ?? 'GET'
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}

      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }

      if (method === 'POST' && path === '/v1/control/agents/snapshot') {
        return send(200, { ok: true, synced: true })
      }
      if (method === 'POST' && path === '/v1/control/runners/skills-heartbeat') {
        return send(200, { ok: true })
      }
      if (method === 'GET' && (path === '/v1/control/action-items' || path === '/v1/control/action-center')) {
        const pid = url.searchParams.get('project_id')
        const filtered =
          pid && pid !== 'all' ? actionItems.filter((a) => a.project_id === pid) : actionItems
        return send(200, { ok: true, items: filtered })
      }
      if (method === 'GET' && path === '/v1/control/tickets') {
        const pid = url.searchParams.get('project_id')
        const allTickets = Array.from(tickets.values())
        const filtered =
          pid && pid !== 'all' ? allTickets.filter((t) => t.project_id === pid) : allTickets
        return send(200, { ok: true, tickets: filtered })
      }
      if (method === 'POST' && path === '/v1/control/wiki/query') {
        return send(200, { ok: true, pages: [] })
      }
      if (method === 'POST' && path === '/v1/control/locks/acquire') {
        return send(200, {
          ok: true,
          lease: {
            lease_id: `lease-${Date.now()}`,
            lock_key: body.lock_key,
            kind: body.kind ?? 'ticket_lease',
            fencing_token: 1,
            holder_runner_id: body.holder_runner_id,
            holder_agent_id: body.holder_agent_id ?? 'agent-1',
            acquired_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            released_at: null,
          },
        })
      }
      if (method === 'POST' && path === '/v1/control/locks/renew') {
        return send(200, {
          ok: true,
          lease: {
            lease_id: body.lease_id,
            lock_key: body.lock_key,
            kind: 'ticket_lease',
            fencing_token: body.fencing_token ?? 1,
            holder_runner_id: body.holder_runner_id,
            holder_agent_id: 'agent-1',
            acquired_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            released_at: null,
          },
        })
      }
      if (method === 'POST' && path === '/v1/control/locks/release') {
        return send(200, { ok: true, released: true })
      }
      if (method === 'POST' && path === '/v1/control/loop-logs/batch') {
        const logs = Array.isArray(body.logs) ? (body.logs as Array<{ log_id: string }>) : []
        return send(200, {
          ok: true,
          accepted: logs.map((l) => l.log_id),
          duplicates: [],
        })
      }
      if (method === 'POST' && path === '/v1/control/runs') {
        return send(200, { ok: true, run_id: body.run_id })
      }

      const claimMatch = path.match(/^\/v1\/control\/tickets\/([^/]+)\/claim$/)
      if (method === 'POST' && claimMatch) {
        const tid = decodeURIComponent(claimMatch[1]!)
        if (opts.claimConflictTicketId === tid) {
          return send(409, { ok: false, error: 'LOCK_CONFLICT: already leased' })
        }
        const t = tickets.get(tid) ?? { ticket_id: tid, status: 'in_progress', thread_seq: 1 }
        t.status = 'in_progress'
        tickets.set(tid, t)
        return send(200, {
          ok: true,
          ticket: t,
          lease: {
            lease_id: `lease-${tid}`,
            lock_key: `ticket:${tid}`,
            kind: 'ticket_lease',
            fencing_token: 1,
            holder_runner_id: body.runner_id,
            holder_agent_id: body.agent_id ?? 'agent-1',
            acquired_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            released_at: null,
          },
        })
      }

      const handoffMatch = path.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
      if (method === 'POST' && handoffMatch) {
        const tid = decodeURIComponent(handoffMatch[1]!)
        const t = tickets.get(tid)
        if (t) t.thread_seq = Number(t.thread_seq ?? 1) + 1
        return send(200, {
          ok: true,
          handoff: {
            handoff_id: `ho-${tid}`,
            thread_seq: body.thread_seq ?? 2,
            ...body,
          },
        })
      }

      const closeMatch = path.match(/^\/v1\/control\/tickets\/([^/]+)\/close$/)
      if (method === 'POST' && closeMatch) {
        const tid = decodeURIComponent(closeMatch[1]!)
        ticketCloses.push({ ticketId: tid, body })
        const t = tickets.get(tid)
        if (t) t.status = 'done'
        return send(200, { ok: true, closed: true, lease_released: true })
      }

      const ticketMatch = path.match(/^\/v1\/control\/tickets\/([^/]+)$/)
      if (ticketMatch) {
        const tid = decodeURIComponent(ticketMatch[1]!)
        if (method === 'GET') {
          const t = tickets.get(tid) ?? {
            ticket_id: tid,
            project_id: '_platform',
            env: 'production',
            status: 'in_progress',
            thread_seq: 1,
          }
          return send(200, {
            ok: true,
            ticket: t,
            threads: [],
            memories: [],
            latest_handoff: null,
          })
        }
        if (method === 'PATCH') {
          ticketPatches.push({ ticketId: tid, body })
          const t = tickets.get(tid)
          if (t && typeof body.status === 'string') t.status = body.status
          return send(200, { ok: true, ticket: t ?? { ticket_id: tid, ...body } })
        }
      }

      const actionClaimMatch =
        path.match(/^\/v1\/control\/action-items\/([^/]+)\/claim$/) ??
        path.match(/^\/v1\/control\/action-center\/([^/]+)\/claim$/)
      if (method === 'POST' && actionClaimMatch) {
        const itemId = decodeURIComponent(actionClaimMatch[1]!)
        const item = actionItems.find((a) => a.item_id === itemId)
        return send(200, {
          ok: true,
          claimed: true,
          ticket_id: String(item?.ticket_id ?? `TK-${itemId}`),
          item,
        })
      }

      return send(200, { ok: true })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    ticketPatches,
    ticketCloses,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('Package B: patrol daemon process hardening', () => {
  it('B1: prevents ghost delivery by routing non-_platform business site & _console commits to in_review with [Awaiting Host Deploy] when hostDeployRunner is missing or fails', async () => {
    const { repoDir: siteRepoDir } = createRepoWithOrigin()
    const siteMock = await startMockControlServer({
      tickets: [
        {
          ticket_id: 'TK-site-no-deploy',
          project_id: 'dtcshield',
          env: 'production',
          type: 'bug',
          title: 'Fix pricing headline',
          description: 'Update headline copy',
          status: 'ready',
          priority: 'P1',
          thread_seq: 1,
          payload: { execution_mode: 'scoped_repair', workdir: siteRepoDir },
        },
      ],
    })

    try {
      const siteClient = new DashboardHttpClient({ baseUrl: siteMock.baseUrl, token: 'tok' })

      // 1) Business site standalone ticket WITHOUT hostDeployRunner -> MUST route to in_review (never done)
      const noDeploySummary = await runDaemonTick({
        client: siteClient,
        runnerId: 'netcup-01',
        smokeUrl: 'https://dtcshield.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: 'dtcshield',
        inMemoryStore: true,
        enforceEvidenceGateOnMock: true,
        agyRunner: async (inv) => {
          writeFileSync(join(inv.cwd!, 'site-fix.txt'), 'fixed\n', 'utf8')
          gitSync(inv.cwd!, ['add', 'site-fix.txt'])
          gitSync(inv.cwd!, ['commit', '-m', 'fix: site headline'])
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            duration_ms: 50,
            tokens_in: 100,
            tokens_out: 40,
            cost_usd: 0.01,
            exit_code: 0,
            command: 'mock-agy',
            summary: 'Committed site headline fix',
            verified_facts: ['unit tests pass'],
            completed_steps: ['edit', 'commit'],
            dead_ends: [],
            next_actions: [],
            open_blockers: [],
            evidence_refs: ['vitest:pass'],
          }
        },
        hostVerifyRunner: async () => ({
          ok: true,
          exit_code: 0,
          command: 'pnpm test',
          stdout: 'all green',
          stderr: '',
        }),
      })

      expect(noDeploySummary.results[0]?.ticket_id).toBe('TK-site-no-deploy')
      expect(noDeploySummary.results[0]?.ticket_status).toBe('in_review')
      expect(siteMock.ticketCloses).toHaveLength(0)
      const sitePatch = siteMock.ticketPatches.find((p) => p.ticketId === 'TK-site-no-deploy')
      expect(sitePatch?.body.status).toBe('in_review')
      expect(String(sitePatch?.body.note)).toContain('[Awaiting Host Deploy]')
      expect(String(sitePatch?.body.note)).toContain('project=dtcshield')
      expect(String(sitePatch?.body.note)).toContain(siteRepoDir)
      expect(String(sitePatch?.body.note)).toMatch(/commit=[0-9a-f]{7,}/)
    } finally {
      await siteMock.close()
    }

    // 2) _console action item WITH failing hostDeployRunner -> MUST route to in_review with [Awaiting Host Deploy]
    const { repoDir: consoleRepoDir } = createRepoWithOrigin()
    const consoleMock = await startMockControlServer({
      actionItems: [
        {
          item_id: 'act-console-fail-deploy',
          project_id: '_console',
          env: 'production',
          kind: 'bug',
          title: 'Fix console cron badge',
          summary: 'Update cron status badge',
          severity: 'P1',
          autonomy_level: 'A2',
          status: 'open',
          dispatchable: true,
          ticket_id: 'TK-console-fail-deploy',
          payload: { execution_mode: 'scoped_repair', workdir: consoleRepoDir },
        },
      ],
    })

    try {
      const consoleClient = new DashboardHttpClient({ baseUrl: consoleMock.baseUrl, token: 'tok' })
      const failDeploySummary = await runDaemonTick({
        client: consoleClient,
        runnerId: 'netcup-01',
        smokeUrl: 'https://console.aisaaskit.app',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: '_console',
        pollTickets: false,
        inMemoryStore: true,
        enforceEvidenceGateOnMock: true,
        agyRunner: async (inv) => {
          writeFileSync(join(inv.cwd!, 'console-fix.txt'), 'fixed\n', 'utf8')
          gitSync(inv.cwd!, ['add', 'console-fix.txt'])
          gitSync(inv.cwd!, ['commit', '-m', 'fix: console badge'])
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            duration_ms: 50,
            tokens_in: 100,
            tokens_out: 40,
            cost_usd: 0.01,
            exit_code: 0,
            command: 'mock-agy',
            summary: 'Committed console badge fix',
            verified_facts: ['unit tests pass'],
            completed_steps: ['edit', 'commit'],
            dead_ends: [],
            next_actions: [],
            open_blockers: [],
            evidence_refs: ['vitest:pass'],
          }
        },
        hostVerifyRunner: async () => ({
          ok: true,
          exit_code: 0,
          command: 'pnpm test',
          stdout: 'all green',
          stderr: '',
        }),
        hostDeployRunner: async () => ({
          ok: false,
          command: 'wrangler deploy',
          error: 'Cloudflare API 502 Bad Gateway',
        }),
      })

      expect(failDeploySummary.results[0]?.ticket_status).toBe('in_review')
      expect(consoleMock.ticketCloses).toHaveLength(0)
      const consolePatch = consoleMock.ticketPatches.find(
        (p) => p.ticketId === 'TK-console-fail-deploy',
      )
      expect(consolePatch?.body.status).toBe('in_review')
      expect(String(consolePatch?.body.note)).toContain('[Awaiting Host Deploy]')
      expect(String(consolePatch?.body.note)).toContain('Cloudflare API 502 Bad Gateway')
      expect(String(consolePatch?.body.note)).toContain(consoleRepoDir)
    } finally {
      await consoleMock.close()
    }
  })

  it('B1b: allows non-_platform business site to auto-close done when hostDeployRunner succeeds, and allows _platform without hostDeployRunner', () => {
    const baseRes = {
      ok: true,
      verdict: 'passed' as const,
      resolution: 'fixed' as const,
      model: 'gemini-4-neon-medium',
      effort: 'medium',
      mode: 'scoped_repair' as const,
      duration_ms: 100,
      tokens_in: 10,
      tokens_out: 10,
      cost_usd: 0.01,
      exit_code: 0,
      command: 'agy',
      summary: 'done',
      verified_facts: [],
      completed_steps: [],
      dead_ends: [],
      next_actions: [],
      open_blockers: [],
      evidence_refs: [],
    }

    const siteDeployed = evaluateScopedRepairEvidenceGate({
      agyRes: baseRes,
      evidenceCheck: {
        isGitRepo: true,
        hasGitAdvance: true,
        isMockRunner: false,
        headCommit: 'abcdef1',
        hostVerifyExitCode: 0,
        hostVerifyCommand: 'pnpm test',
        projectId: 'dtcshield',
        repoPath: '/root/repos/dtcshield',
        requiresHostDeploy: true,
        hostDeployInvoked: true,
        hostDeployOk: true,
      },
    })
    expect(siteDeployed.verified).toBe(true)

    const platformMerged = evaluateScopedRepairEvidenceGate({
      agyRes: baseRes,
      evidenceCheck: {
        isGitRepo: true,
        hasGitAdvance: true,
        isMockRunner: false,
        headCommit: 'abcdef1',
        hostVerifyExitCode: 0,
        hostVerifyCommand: 'pnpm --filter @aisaaskit/cli test',
        projectId: '_platform',
        repoPath: '/root/repos/aisaas',
        requiresHostDeploy: false,
        hostDeployInvoked: false,
        hostDeployOk: false,
      },
    })
    expect(platformMerged.verified).toBe(true)
  })

  it('B2a: formatHostVerifyFailureTail strips ANSI, redacts secrets, caps to last 20 lines, and attaches tail to ticket comment on host verify failure', async () => {
    const noisyStdout = Array.from({ length: 30 }, (_, i) => `line-${i + 1}: ok`).join('\n')
    const secretStderr = [
      '\u001b[31mFAIL src/__tests__/foo.test.ts\u001b[0m',
      'Authorization: Bearer super_secret_bearer_token_123456',
      'CLOUDFLARE_API_TOKEN=cf_secret_value_abcdef98765',
      'npm token npm_AbCdEfGhIjKlMnOpQrStUvWx',
      'AssertionError: expected 200 to be 400',
    ].join('\n')

    const tail = formatHostVerifyFailureTail(noisyStdout, secretStderr)
    const lines = tail.split('\n')
    expect(lines.length).toBeLessThanOrEqual(20)
    expect(tail).not.toContain('\u001b[')
    expect(tail).not.toContain('super_secret_bearer_token_123456')
    expect(tail).not.toContain('cf_secret_value_abcdef98765')
    expect(tail).not.toContain('npm_AbCdEfGhIjKlMnOpQrStUvWx')
    expect(tail).toContain('[REDACTED]')
    expect(tail).toContain('AssertionError: expected 200 to be 400')

    const { repoDir } = createRepoWithOrigin()
    const mock = await startMockControlServer({
      tickets: [
        {
          ticket_id: 'TK-verify-fail-tail',
          project_id: '_platform',
          env: 'production',
          type: 'sdk_bug',
          title: 'Fix failing test',
          description: 'Test verifier tail',
          status: 'ready',
          priority: 'P1',
          thread_seq: 1,
          payload: { execution_mode: 'scoped_repair', workdir: repoDir },
        },
      ],
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      const summary = await runDaemonTick({
        client,
        runnerId: 'netcup-01',
        smokeUrl: 'https://console.aisaaskit.app',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: '_platform',
        inMemoryStore: true,
        enforceEvidenceGateOnMock: true,
        agyRunner: async (inv) => {
          writeFileSync(join(inv.cwd!, 'broken.txt'), 'broken\n', 'utf8')
          gitSync(inv.cwd!, ['add', 'broken.txt'])
          gitSync(inv.cwd!, ['commit', '-m', 'fix: broken'])
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            duration_ms: 40,
            tokens_in: 100,
            tokens_out: 40,
            cost_usd: 0.01,
            exit_code: 0,
            command: 'mock-agy',
            summary: 'Applied fix',
            verified_facts: [],
            completed_steps: ['edit', 'commit'],
            dead_ends: [],
            next_actions: [],
            open_blockers: [],
            evidence_refs: [],
          }
        },
        hostVerifyRunner: async () => ({
          ok: false,
          exit_code: 1,
          command: 'pnpm --filter @aisaaskit/cli test',
          stdout: noisyStdout,
          stderr: secretStderr,
        }),
      })

      expect(summary.results[0]?.ticket_status).toBe('in_review')
      const patch = mock.ticketPatches.find((p) => p.ticketId === 'TK-verify-fail-tail')
      expect(String(patch?.body.note)).toContain('Verification output tail:')
      expect(String(patch?.body.note)).toContain('AssertionError: expected 200 to be 400')
      expect(String(patch?.body.note)).not.toContain('super_secret_bearer_token_123456')
    } finally {
      await mock.close()
    }
  })

  it('B2b: inferPnpmWorkspaceTestFilters scopes tests to modified packages and falls back to full repo on core, contracts, or unmapped paths', () => {
    const wsRoot = makeTempDir('pkg-b-ws-')
    writeFileSync(
      join(wsRoot, 'pnpm-workspace.yaml'),
      'packages:\n  - "packages/*"\n  - "plugins/*"\n  - "services/*"\n',
      'utf8',
    )

    const makePkg = (rel: string, name: string, testScript?: string) => {
      const dir = join(wsRoot, rel)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name, scripts: testScript ? { test: testScript } : {} }),
        'utf8',
      )
    }

    makePkg('packages/core', '@aisaaskit/core', 'vitest run')
    makePkg('packages/contracts', '@aisaaskit/contracts', 'vitest run')
    makePkg('packages/kit', '@aisaaskit/kit', 'vitest run')
    makePkg('packages/agent', '@aisaaskit/agent', 'vitest run')
    makePkg('packages/game-sdk', '@aisaaskit/game-sdk', 'vitest run')
    makePkg('packages/cli', '@aisaaskit/cli', 'vitest run')
    makePkg('plugins/patrol', '@aisaaskit/plugin-patrol', 'vitest run')
    makePkg('services/sandbox-runner', '@aisaaskit/sandbox-runner', 'vitest run')
    makePkg('packages/meta-no-test', '@aisaaskit/meta', 'echo "Error: no test specified"')

    expect(
      inferPnpmWorkspaceTestFilters(wsRoot, ['plugins/patrol/src/cli-daemon.ts']),
    ).toEqual({ filters: ['@aisaaskit/plugin-patrol'] })

    expect(
      inferPnpmWorkspaceTestFilters(wsRoot, [
        'packages/kit/src/seo.ts',
        'packages/cli/src/services/project/deploy/push.ts',
      ]),
    ).toEqual({ filters: ['@aisaaskit/agent', '@aisaaskit/cli', '@aisaaskit/kit'] })

    // packages/kit includes downstream @aisaaskit/agent when present; packages/game-sdk includes @aisaaskit/cli and omits @aisaaskit/plugin-game when absent
    expect(
      inferPnpmWorkspaceTestFilters(wsRoot, ['packages/kit/src/seo.ts']),
    ).toEqual({ filters: ['@aisaaskit/agent', '@aisaaskit/kit'] })

    expect(
      inferPnpmWorkspaceTestFilters(wsRoot, ['packages/game-sdk/src/index.ts']),
    ).toEqual({ filters: ['@aisaaskit/cli', '@aisaaskit/game-sdk'] })

    expect(
      inferPnpmWorkspaceTestFilters(wsRoot, [
        'packages/agent/src/loop.ts',
        'packages/game-sdk/src/index.ts',
        'services/sandbox-runner/src/server.ts',
      ]),
    ).toEqual({
      filters: [
        '@aisaaskit/agent',
        '@aisaaskit/cli',
        '@aisaaskit/game-sdk',
        '@aisaaskit/sandbox-runner',
      ],
    })

    // Once plugins/game is present in workspace, modifying packages/game-sdk also includes downstream @aisaaskit/plugin-game alongside @aisaaskit/cli
    makePkg('plugins/game', '@aisaaskit/plugin-game', 'vitest run')
    expect(
      inferPnpmWorkspaceTestFilters(wsRoot, ['packages/game-sdk/src/index.ts']),
    ).toEqual({ filters: ['@aisaaskit/cli', '@aisaaskit/game-sdk', '@aisaaskit/plugin-game'] })

    // Workspace without @aisaaskit/agent or @aisaaskit/cli should not fail or emit nonexistent downstream filter
    const minimalWsRoot = makeTempDir('pkg-b-ws-min-')
    writeFileSync(join(minimalWsRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf8')
    mkdirSync(join(minimalWsRoot, 'packages/kit'), { recursive: true })
    writeFileSync(
      join(minimalWsRoot, 'packages/kit/package.json'),
      JSON.stringify({ name: '@aisaaskit/kit', scripts: { test: 'vitest run' } }),
      'utf8',
    )
    mkdirSync(join(minimalWsRoot, 'packages/game-sdk'), { recursive: true })
    writeFileSync(
      join(minimalWsRoot, 'packages/game-sdk/package.json'),
      JSON.stringify({ name: '@aisaaskit/game-sdk', scripts: { test: 'vitest run' } }),
      'utf8',
    )
    expect(
      inferPnpmWorkspaceTestFilters(minimalWsRoot, ['packages/kit/src/seo.ts']),
    ).toEqual({ filters: ['@aisaaskit/kit'] })
    expect(
      inferPnpmWorkspaceTestFilters(minimalWsRoot, ['packages/game-sdk/src/index.ts']),
    ).toEqual({ filters: ['@aisaaskit/game-sdk'] })

    const coreRes = inferPnpmWorkspaceTestFilters(wsRoot, [
      'packages/core/src/errors.ts',
      'packages/cli/src/index.ts',
    ])
    expect(coreRes.filters).toEqual([])
    expect(coreRes.fallbackReason).toContain('core_package_modified')

    const contractsRes = inferPnpmWorkspaceTestFilters(wsRoot, [
      'packages/contracts/src/cli.ts',
      'packages/cli/src/index.ts',
    ])
    expect(contractsRes.filters).toEqual([])
    expect(contractsRes.fallbackReason).toContain('contracts_package_modified')

    const rootFileRes = inferPnpmWorkspaceTestFilters(wsRoot, ['skills/aisaaskit-dev/SKILL.md'])
    expect(rootFileRes.filters).toEqual([])
    expect(rootFileRes.fallbackReason).toContain('unmapped_path')

    const noTestPkgRes = inferPnpmWorkspaceTestFilters(wsRoot, ['packages/meta-no-test/index.ts'])
    expect(noTestPkgRes.filters).toEqual([])
    expect(noTestPkgRes.fallbackReason).toContain('package_without_test')

    // Transitive reverse workspace:* dependents across dependencies, devDependencies, peerDependencies
    // + explicit @aisaaskit/extractors -> @aisaaskit/cli reverse edge
    const depWsRoot = makeTempDir('pkg-b-ws-deps-')
    writeFileSync(
      join(depWsRoot, 'pnpm-workspace.yaml'),
      'packages:\n  - "packages/*"\n  - "plugins/*"\n  - "services/*"\n',
      'utf8',
    )
    const makeDepPkg = (
      rel: string,
      pkgJson: {
        name: string
        scripts?: Record<string, string>
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
        peerDependencies?: Record<string, string>
      },
    ) => {
      const dir = join(depWsRoot, rel)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify(pkgJson), 'utf8')
    }

    makeDepPkg('packages/kit', {
      name: '@aisaaskit/kit',
      scripts: { test: 'vitest run' },
    })
    makeDepPkg('packages/agent', {
      name: '@aisaaskit/agent',
      scripts: { test: 'vitest run' },
      dependencies: { '@aisaaskit/kit': 'workspace:*' },
    })
    makeDepPkg('services/sandbox-runner', {
      name: '@aisaaskit/sandbox-runner',
      scripts: { test: 'vitest run' },
      devDependencies: { '@aisaaskit/agent': 'workspace:*' },
    })
    makeDepPkg('packages/extractors', {
      name: '@aisaaskit/extractors',
      scripts: { test: 'vitest run' },
    })
    makeDepPkg('packages/cli', {
      name: '@aisaaskit/cli',
      scripts: { test: 'vitest run' },
    })
    makeDepPkg('packages/bridge-no-test', {
      name: '@aisaaskit/bridge-no-test',
      peerDependencies: { '@aisaaskit/sandbox-runner': 'workspace:*' },
    })
    makeDepPkg('plugins/downstream-consumer', {
      name: '@aisaaskit/downstream-consumer',
      scripts: { test: 'vitest run' },
      dependencies: { '@aisaaskit/bridge-no-test': 'workspace:*' },
    })

    // Editing packages/agent filters @aisaaskit/agent + devDep @aisaaskit/sandbox-runner + transitive @aisaaskit/downstream-consumer
    expect(
      inferPnpmWorkspaceTestFilters(depWsRoot, ['packages/agent/src/loop.ts']),
    ).toEqual({
      filters: [
        '@aisaaskit/agent',
        '@aisaaskit/downstream-consumer',
        '@aisaaskit/sandbox-runner',
      ],
    })

    // Editing packages/kit transitively includes @aisaaskit/agent, @aisaaskit/sandbox-runner, and @aisaaskit/downstream-consumer (skipping no-test bridge)
    expect(
      inferPnpmWorkspaceTestFilters(depWsRoot, ['packages/kit/src/seo.ts']),
    ).toEqual({
      filters: [
        '@aisaaskit/agent',
        '@aisaaskit/downstream-consumer',
        '@aisaaskit/kit',
        '@aisaaskit/sandbox-runner',
      ],
    })

    // Editing packages/extractors includes explicit reverse edge @aisaaskit/cli
    expect(
      inferPnpmWorkspaceTestFilters(depWsRoot, ['packages/extractors/src/web.ts']),
    ).toEqual({
      filters: ['@aisaaskit/cli', '@aisaaskit/extractors'],
    })
  })

  it('B2c: cleans up ephemeral patrol-ro-config-* directories in finally on both normal completion and lock-conflict early return', async () => {
    const observedConfigDirs: string[] = []
    const mock = await startMockControlServer({
      tickets: [
        {
          ticket_id: 'TK-ro-cleanup-ok',
          project_id: 'dtcshield',
          env: 'production',
          type: 'research',
          title: 'Competitor analysis',
          description: 'Read-only competitor audit',
          status: 'ready',
          priority: 'P2',
          thread_seq: 1,
          payload: { execution_mode: 'research_analysis' },
        },
        {
          ticket_id: 'TK-ro-cleanup-conflict',
          project_id: 'dtcshield',
          env: 'production',
          type: 'research',
          title: 'Conflicting read-only ticket',
          description: 'Will hit 409 lock conflict',
          status: 'ready',
          priority: 'P2',
          thread_seq: 1,
          payload: { execution_mode: 'research_analysis' },
        },
      ],
      claimConflictTicketId: 'TK-ro-cleanup-conflict',
    })

    try {
      const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok' })
      await runDaemonTick({
        client,
        runnerId: 'netcup-01',
        smokeUrl: 'https://dtcshield.com',
        autonomy: 'A2',
        executor: 'agy',
        env: 'production',
        projectId: 'dtcshield',
        inMemoryStore: true,
        agyRunner: async (inv) => {
          if (inv.ephemeralConfigDir) {
            observedConfigDirs.push(inv.ephemeralConfigDir)
            expect(existsSync(inv.ephemeralConfigDir)).toBe(true)
          }
          return {
            ok: true,
            verdict: 'passed',
            resolution: 'needs_review',
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: inv.mode,
            duration_ms: 20,
            tokens_in: 50,
            tokens_out: 20,
            cost_usd: 0.002,
            exit_code: 0,
            command: 'mock-agy',
            summary: 'Research completed',
            verified_facts: [],
            completed_steps: ['research'],
            dead_ends: [],
            next_actions: [],
            open_blockers: [],
            evidence_refs: [],
          }
        },
      })

      expect(observedConfigDirs.length).toBeGreaterThanOrEqual(1)
      for (const dir of observedConfigDirs) {
        expect(existsSync(dir)).toBe(false)
      }

      // Direct helper safety check: ignores non-patrol-ro-config dirs
      const safeDir = makeTempDir('not-patrol-ro-')
      cleanupEphemeralReadOnlyConfigDir(safeDir)
      expect(existsSync(safeDir)).toBe(true)
    } finally {
      await mock.close()
    }
  })
})
