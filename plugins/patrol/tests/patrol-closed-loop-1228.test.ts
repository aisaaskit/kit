import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FailureCategorySchema } from '@aisaaskit/contracts'
import {
  checkHostCliVersionPolicy,
  clearHostCliVersionPolicyCache,
  evaluateScopedRepairEvidenceGate,
  finalizeAgyTicketStatus,
  HOST_CLI_POLICY_CACHE_TTL_MS,
  isPlatformCliWorkItem,
  parseAgyJsonOutput,
  resolveConcurrencyScopeKey,
  resolveProjectLocalDir,
  runDaemonTick,
  runHostDeterministicVerification,
} from '../src/cli-daemon.js'
import { DashboardHttpClient } from '../src/dashboard-http-client.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Patrol Test',
      GIT_AUTHOR_EMAIL: 'patrol@test.local',
      GIT_COMMITTER_NAME: 'Patrol Test',
      GIT_COMMITTER_EMAIL: 'patrol@test.local',
    },
  }).trim()
}

function createRepoWithBareOrigin(): { bareDir: string; repoDir: string; baseSha: string } {
  const root = makeTempDir('patrol-1228-repo-')
  const bareDir = join(root, 'origin.git')
  const repoDir = join(root, 'work')
  mkdirSync(bareDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  gitSync(bareDir, ['init', '--bare', '-b', 'main'])
  gitSync(repoDir, ['init', '-b', 'main'])
  writeFileSync(join(repoDir, 'README.md'), 'initial\n', 'utf8')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'index.ts'), 'export const v = 1\n', 'utf8')
  gitSync(repoDir, ['add', '-A'])
  gitSync(repoDir, ['commit', '-m', 'chore: init'])
  gitSync(repoDir, ['remote', 'add', 'origin', bareDir])
  gitSync(repoDir, ['push', '-u', 'origin', 'main'])
  const baseSha = gitSync(repoDir, ['rev-parse', '--short', 'HEAD'])
  return { bareDir, repoDir, baseSha }
}

interface MockServerOpts {
  sdkPolicyStatus?: number
  sdkPolicyBody?: Record<string, unknown>
  tickets?: Array<Record<string, unknown>>
  actionItems?: Array<Record<string, unknown>>
}

async function startMockConsoleServer(opts: MockServerOpts = {}) {
  const tickets = new Map<string, Record<string, unknown>>()
  for (const t of opts.tickets ?? []) {
    tickets.set(String(t.ticket_id), { ...t })
  }
  const actionItems = (opts.actionItems ?? []).map((a) => ({ ...a }))

  const calls: Array<{ method: string; url: string; body?: unknown }> = []
  const loopLogs: Array<Record<string, unknown>> = []
  const handoffs: Array<{ ticketId: string; body: Record<string, unknown> }> = []
  const ticketPatches: Array<{ ticketId: string; body: Record<string, unknown> }> = []
  const repoBreakerReports: Array<{ projectId: string; body: Record<string, unknown> }> = []
  let sdkPolicyHits = 0
  let tokenCounter = 0

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const url = req.url ?? '/'
      const method = (req.method ?? 'GET').toUpperCase()
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      calls.push({ method, url, body: raw ? body : undefined })

      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(data))
      }

      if (method === 'GET' && url.split('?')[0] === '/v1/sdk-policy') {
        sdkPolicyHits++
        if (opts.sdkPolicyStatus && opts.sdkPolicyStatus !== 200) {
          return send(opts.sdkPolicyStatus, opts.sdkPolicyBody ?? { error: 'unavailable' })
        }
        if (opts.sdkPolicyBody) {
          return send(200, opts.sdkPolicyBody)
        }
        return send(404, { error: 'not_found' })
      }

      if (method === 'POST' && url === '/v1/control/agents/snapshot') {
        return send(200, { ok: true, updated_instances: 1, updated_quota_groups: 1 })
      }
      if (method === 'POST' && url === '/v1/control/runners/skills-heartbeat') {
        return send(200, { ok: true })
      }
      if (method === 'GET' && url.startsWith('/v1/control/projects')) {
        return send(200, { ok: true, projects: [] })
      }
      if (method === 'GET' && url.startsWith('/v1/control/action-center')) {
        return send(200, { ok: true, items: actionItems })
      }
      if (method === 'GET' && url.startsWith('/v1/control/tickets')) {
        return send(200, { ok: true, tickets: [...tickets.values()] })
      }
      if (method === 'GET' && url.startsWith('/v1/control/cluster/categories')) {
        return send(200, { ok: true, categories: [] })
      }
      if (method === 'GET' && url.startsWith('/v1/control/wiki/query')) {
        return send(200, { ok: true, pages: [] })
      }
      if (method === 'POST' && url === '/v1/control/locks/acquire') {
        tokenCounter++
        return send(200, {
          ok: true,
          lease: {
            lock_key: body.lock_key,
            kind: body.kind ?? 'ticket_lease',
            lease_id: `lease-${tokenCounter}`,
            fencing_token: tokenCounter,
            holder_runner_id: body.holder_runner_id ?? 'runner',
            holder_agent_id: body.holder_agent_id ?? 'agent',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        })
      }
      if (method === 'POST' && url === '/v1/control/locks/renew') {
        return send(200, {
          ok: true,
          lease: {
            lock_key: body.lock_key,
            kind: 'ticket_lease',
            lease_id: body.lease_id ?? 'lease-1',
            fencing_token: Number(body.fencing_token ?? 1),
            holder_runner_id: body.holder_runner_id ?? 'runner',
            holder_agent_id: body.holder_agent_id ?? 'agent',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        })
      }
      if (method === 'POST' && url === '/v1/control/locks/release') {
        return send(200, {
          ok: true,
          released: true,
          lock_key: body.lock_key,
          fencing_token: body.fencing_token,
        })
      }
      if (method === 'POST' && url === '/v1/control/loop-logs/batch') {
        const logs = Array.isArray(body.logs) ? (body.logs as Array<Record<string, unknown>>) : []
        loopLogs.push(...logs)
        return send(200, { ok: true, accepted: logs.length, duplicates: 0 })
      }
      if (method === 'POST' && url === '/v1/control/runs') {
        return send(200, { ok: true, run_id: body.run_id ?? 'run-1' })
      }

      const claimActionMatch = url.match(/^\/v1\/control\/action-center\/([^/]+)\/claim$/)
      if (method === 'POST' && claimActionMatch) {
        const itemId = decodeURIComponent(claimActionMatch[1]!)
        const item = actionItems.find((a) => a.item_id === itemId)
        const ticketId = `tk-${itemId}`
        if (!tickets.has(ticketId)) {
          tickets.set(ticketId, {
            ticket_id: ticketId,
            project_id: item?.project_id ?? 'demo-site',
            env: item?.env ?? 'sandbox',
            type: 'bug',
            status: 'in_progress',
            priority: 'P1',
            title: item?.title ?? 'Action item ticket',
            description: item?.summary ?? '',
            thread_seq: 1,
            symptoms: [],
          })
        }
        return send(200, {
          ok: true,
          claimed: true,
          ticket_id: ticketId,
          item: { ...item, status: 'claimed', ticket_id: ticketId },
        })
      }

      const claimTicketMatch = url.match(/^\/v1\/control\/tickets\/([^/]+)\/claim$/)
      if (method === 'POST' && claimTicketMatch) {
        const ticketId = decodeURIComponent(claimTicketMatch[1]!)
        tokenCounter++
        const t = tickets.get(ticketId) ?? { ticket_id: ticketId, status: 'in_progress', thread_seq: 1 }
        t.status = 'in_progress'
        return send(200, {
          ok: true,
          claimed: true,
          ticket: t,
          lease: {
            lock_key: `ticket:${ticketId}`,
            kind: 'ticket_lease',
            lease_id: `lease-${tokenCounter}`,
            fencing_token: tokenCounter,
            holder_runner_id: body.runner_id ?? 'runner',
            holder_agent_id: body.agent_id ?? 'agent',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        })
      }

      const ctxMatch = url.match(/^\/v1\/control\/tickets\/([^/]+)\/context$/)
      if (method === 'GET' && ctxMatch) {
        const ticketId = decodeURIComponent(ctxMatch[1]!)
        const t = tickets.get(ticketId) ?? {
          ticket_id: ticketId,
          project_id: 'demo-site',
          env: 'sandbox',
          status: 'in_progress',
          thread_seq: 1,
        }
        return send(200, {
          ok: true,
          ticket: t,
          threads: [],
          latest_handoff: null,
          memories: [],
        })
      }

      const handoffMatch = url.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
      if (method === 'POST' && handoffMatch) {
        const ticketId = decodeURIComponent(handoffMatch[1]!)
        handoffs.push({ ticketId, body })
        return send(200, {
          ok: true,
          handoff: {
            ...body,
            handoff_id: `ho-${handoffs.length}`,
            ticket_id: ticketId,
            thread_seq: body.thread_seq ?? 2,
          },
        })
      }

      const patchTicketMatch = url.match(/^\/v1\/control\/tickets\/([^/]+)$/)
      if (method === 'PATCH' && patchTicketMatch) {
        const ticketId = decodeURIComponent(patchTicketMatch[1]!)
        ticketPatches.push({ ticketId, body })
        const t = tickets.get(ticketId)
        if (t && body.status) t.status = body.status
        return send(200, { ok: true, ticket: t ?? { ticket_id: ticketId, ...body } })
      }

      const breakerMatch = url.match(/^\/v1\/control\/projects\/([^/]+)\/repo-breaker\/failure$/)
      if (method === 'POST' && breakerMatch) {
        const projectId = decodeURIComponent(breakerMatch[1]!)
        repoBreakerReports.push({ projectId, body })
        return send(200, { ok: true, failure_count: repoBreakerReports.length, tripped: false })
      }

      return send(404, { error: `unhandled ${method} ${url}` })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const client = new DashboardHttpClient({
    baseUrl,
    token: 'tok-patrol-1228',
    retryDelaysMs: [],
  })

  return {
    baseUrl,
    client,
    calls,
    loopLogs,
    handoffs,
    ticketPatches,
    repoBreakerReports,
    getSdkPolicyHits: () => sdkPolicyHits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

afterEach(() => {
  clearHostCliVersionPolicyCache()
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Patrol Closed-Loop Hardening (1228)', () => {
  describe('Fix 1: Host CLI version preflight before polling tickets', () => {
    it('pauses ticket polling and returns host_cli_blocked=true when host CLI < min_required', async () => {
      const srv = await startMockConsoleServer({
        sdkPolicyBody: {
          schema_version: 1,
          cli_api: '2.0.0',
          updated_at: '2026-12-27T00:00:00Z',
          packages: {
            '@aisaaskit/cli': {
              latest: '0.7.8',
              recommended: '0.7.8',
              min_required: '0.7.7',
              blocked_versions: [],
            },
          },
        },
        tickets: [
          {
            ticket_id: 'tk-site-1',
            project_id: 'demo-site',
            env: 'sandbox',
            type: 'bug',
            status: 'ready',
            priority: 'P1',
            title: 'Site bug should not be polled when host CLI is outdated',
            description: 'desc',
            thread_seq: 1,
            symptoms: [],
          },
        ],
      })

      try {
        const summary = await runDaemonTick({
          client: srv.client,
          runnerId: 'runner-preflight-1',
          smokeUrl: 'http://127.0.0.1:8787',
          autonomy: 'A2',
          env: 'sandbox',
          projectId: 'demo-site',
          executor: 'agy',
          inMemoryStore: true,
          heartbeatIntervalMs: 0,
          collectSkills: () => ({ cli_version: '0.7.5', skills: [], plugins: {} }),
        })

        expect(summary.ok).toBe(false)
        expect(summary.status).toBe('blocked')
        expect(summary.host_cli_blocked).toBe(true)
        expect(summary.host_cli_version).toBe('0.7.5')
        expect(summary.host_cli_min_required).toBe('0.7.7')
        expect(summary.polled).toBe(0)
        expect(summary.processed).toBe(0)
        expect(summary.items_polled).toBe(0)
        expect(summary.items_processed).toBe(0)
        expect(summary.error).toContain('HOST_CLI_VERSION_BLOCKED: host=0.7.5 < min_required=0.7.7')

        // Must NOT poll or claim any action items or tickets
        expect(srv.calls.some((c) => c.url.includes('/v1/control/action-center'))).toBe(false)
        expect(srv.calls.some((c) => c.url.includes('/v1/control/tickets'))).toBe(false)
        expect(srv.getSdkPolicyHits()).toBe(1)
      } finally {
        await srv.close()
      }
    })

    it('fails closed when host CLI is in blocked_versions even if >= min_required', async () => {
      const srv = await startMockConsoleServer({
        sdkPolicyBody: {
          packages: {
            '@aisaaskit/cli': {
              latest: '0.7.11',
              recommended: '0.7.11',
              min_required: '0.7.5',
              blocked_versions: ['0.7.6'],
            },
          },
        },
      })

      try {
        const res = await checkHostCliVersionPolicy({
          client: srv.client,
          cliVersion: '0.7.6',
        })
        expect(res.allowed).toBe(false)
        expect(res.blocked).toBe(true)
        expect(res.reason).toContain('HOST_CLI_VERSION_BLOCKED')
        expect(res.reason).toContain('blocked_versions')
      } finally {
        await srv.close()
      }
    })

    it('caches /v1/sdk-policy for 5-minute TTL and refetches after TTL expires', async () => {
      const srv = await startMockConsoleServer({
        sdkPolicyBody: {
          packages: {
            '@aisaaskit/cli': {
              latest: '0.7.8',
              recommended: '0.7.8',
              min_required: '0.7.6',
              blocked_versions: [],
            },
          },
        },
      })

      try {
        let now = 1_000_000
        const nowMs = () => now

        const r1 = await checkHostCliVersionPolicy({
          client: srv.client,
          cliVersion: '0.7.6',
          nowMs,
        })
        expect(r1.allowed).toBe(true)
        expect(r1.cached).toBe(false)
        expect(srv.getSdkPolicyHits()).toBe(1)

        // Within 5-minute TTL -> served from cache, no HTTP request
        now += HOST_CLI_POLICY_CACHE_TTL_MS - 1_000
        const r2 = await checkHostCliVersionPolicy({
          client: srv.client,
          cliVersion: '0.7.5',
          nowMs,
        })
        expect(r2.blocked).toBe(true)
        expect(r2.cached).toBe(true)
        expect(srv.getSdkPolicyHits()).toBe(1)

        // Past 5-minute TTL -> refetches from Console
        now += 2_000
        const r3 = await checkHostCliVersionPolicy({
          client: srv.client,
          cliVersion: '0.7.8',
          nowMs,
        })
        expect(r3.allowed).toBe(true)
        expect(r3.cached).toBe(false)
        expect(srv.getSdkPolicyHits()).toBe(2)
      } finally {
        await srv.close()
      }
    })

    it('fails open with warning when /v1/sdk-policy returns 404/500 or cli_version is unknown', async () => {
      const srv404 = await startMockConsoleServer({ sdkPolicyStatus: 404 })
      const srv500 = await startMockConsoleServer({ sdkPolicyStatus: 500 })

      try {
        const res404 = await checkHostCliVersionPolicy({
          client: srv404.client,
          cliVersion: '0.7.6',
        })
        expect(res404.allowed).toBe(true)
        expect(res404.blocked).toBe(false)
        expect(res404.warning).toBeTruthy()

        const res500 = await checkHostCliVersionPolicy({
          client: srv500.client,
          cliVersion: '0.7.6',
        })
        expect(res500.allowed).toBe(true)
        expect(res500.blocked).toBe(false)
        expect(res500.warning).toBeTruthy()

        const resUnknown = await checkHostCliVersionPolicy({
          client: srv404.client,
          cliVersion: 'unknown',
        })
        expect(resUnknown.allowed).toBe(true)
        expect(resUnknown.blocked).toBe(false)
        expect(resUnknown.warning).toContain('unknown')
      } finally {
        await srv404.close()
        await srv500.close()
      }
    })
  })

  describe('Fix 2: Independent Verifier exit_code=7 (CLI_VERSION_BLOCKED) infra handling', () => {
    it('marks runHostDeterministicVerification result as infra_blocked when stdout envelope has CLI_VERSION_BLOCKED', async () => {
      const dir = makeTempDir('patrol-verify-infra-')
      const res = await runHostDeterministicVerification({
        workdir: dir,
        ticketId: 'tk-verify-7',
        projectId: 'site-a',
        baseCommit: 'aaaa111',
        headCommit: 'bbbb222',
        customRunner: async () => ({
          ok: false,
          exit_code: 7,
          command: 'aisaaskit project verify --json',
          stdout: JSON.stringify({
            ok: false,
            error: {
              code: 'CLI_VERSION_BLOCKED',
              message: '@aisaaskit/cli@0.7.5 is below min_required 0.7.6',
            },
          }),
          stderr: '',
        }),
      })

      expect(res.ok).toBe(false)
      expect(res.exit_code).toBe(7)
      expect(res.infra_blocked).toBe(true)
      expect(res.error_code).toBe('CLI_VERSION_BLOCKED')

      const gate = evaluateScopedRepairEvidenceGate({
        agyRes: {
          ok: true,
          verdict: 'passed',
          resolution: 'fixed',
          duration_ms: 100,
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          mode: 'scoped_repair',
          command: 'agy',
          exit_code: 0,
          tokens_in: 10,
          tokens_out: 10,
          cost_usd: 0,
          summary: 'Fixed bug',
          verified_facts: [],
          completed_steps: [],
          dead_ends: [],
          next_actions: [],
          open_blockers: [],
          evidence_refs: [],
        },
        evidenceCheck: {
          isGitRepo: true,
          hasGitAdvance: true,
          hostVerifyExitCode: res.exit_code,
          hostVerifyCommand: res.command,
          hostVerifyInfraBlocked: res.infra_blocked,
          hostVerifyErrorCode: res.error_code,
        },
      })

      expect(gate.verified).toBe(false)
      expect(gate.infraBlocked).toBe(true)
      expect(gate.reason).toContain('[Runner Infra Blocked: CLI_VERSION_BLOCKED]')

      // Direct finalizeAgyTicketStatus check: routes to blocked with infra annotation, never auto-closes
      const srv = await startMockConsoleServer({
        tickets: [
          {
            ticket_id: 'tk-direct-infra',
            project_id: 'site-a',
            env: 'sandbox',
            type: 'bug',
            status: 'in_progress',
            priority: 'P1',
            title: 'Direct infra check',
            description: 'desc',
            thread_seq: 1,
            symptoms: [],
          },
        ],
      })
      try {
        const fin = await finalizeAgyTicketStatus({
          client: srv.client,
          ticketId: 'tk-direct-infra',
          invocation: {
            allowed: true,
            mode: 'scoped_repair',
            command: 'agy',
            args: [],
            env: {},
            prompt: 'p',
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            agent_id: 'agent-1',
            model_profile_id: 'mp-1',
            harness: 'agy',
            vendor_family: 'google',
          },
          agyRes: {
            ok: true,
            process_ok: true,
            domain_verdict_failed: false,
            verdict: 'passed',
            resolution: 'fixed',
            duration_ms: 100,
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair',
            command: 'agy',
            exit_code: 0,
            tokens_in: 10,
            tokens_out: 10,
            cost_usd: 0,
            summary: 'Fixed bug locally',
            verified_facts: [],
            completed_steps: [],
            dead_ends: [],
            next_actions: [],
            open_blockers: [],
            evidence_refs: [],
          },
          triggeredA4: [],
          evidenceCheck: {
            isGitRepo: true,
            hasGitAdvance: true,
            hostVerifyExitCode: 7,
            hostVerifyCommand: 'aisaaskit project verify --json',
            hostVerifyInfraBlocked: true,
            hostVerifyErrorCode: 'CLI_VERSION_BLOCKED',
          },
        })
        expect(fin.ticketStatus).toBe('blocked')
        expect(srv.ticketPatches).toHaveLength(1)
        expect(String(srv.ticketPatches[0]!.body.note)).toContain(
          '[Runner Infra Blocked: CLI_VERSION_BLOCKED]',
        )
      } finally {
        await srv.close()
      }
    })

    it('does NOT call reportRepoBreakerFailure and annotates [Runner Infra Blocked: CLI_VERSION_BLOCKED] on both standalone ticket and action item paths', async () => {
      const { repoDir } = createRepoWithBareOrigin()
      const wtBase = makeTempDir('patrol-wt-1228-')

      const srv = await startMockConsoleServer({
        tickets: [
          {
            ticket_id: 'tk-infra-7',
            project_id: 'demo-site',
            env: 'sandbox',
            type: 'bug',
            status: 'ready',
            priority: 'P1',
            title: 'Fix button alignment',
            description: 'Minor CSS fix',
            thread_seq: 1,
            symptoms: [],
            payload: { workdir: repoDir },
          },
        ],
        actionItems: [
          {
            item_id: 'ai-infra-7',
            project_id: 'demo-site',
            env: 'sandbox',
            kind: 'finding',
            status: 'open',
            severity: 'P1',
            autonomy_level: 'A2',
            dispatchable: true,
            title: 'Fix action item bug',
            summary: 'Action item fix',
            payload: {
              action_kind: 'sandbox_repair',
              workdir: repoDir,
            },
          },
        ],
      })

      try {
        const makeCommitAgyRunner = async (invocation: { cwd?: string }) => {
          const workdir = invocation.cwd!
          writeFileSync(join(workdir, 'src', 'index.ts'), `export const v = ${Date.now()}\n`, 'utf8')
          gitSync(workdir, ['add', '-A'])
          gitSync(workdir, ['commit', '-m', 'fix: update index'])
          return {
            ok: true,
            process_ok: true,
            domain_verdict_failed: false,
            verdict: 'passed' as const,
            resolution: 'fixed' as const,
            duration_ms: 50,
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'scoped_repair' as const,
            command: 'agy -p <prompt>',
            exit_code: 0,
            tokens_in: 100,
            tokens_out: 50,
            cost_usd: 0.001,
            summary: 'Committed fix locally',
            verified_facts: ['commit created'],
            completed_steps: ['edit', 'commit'],
            dead_ends: [],
            next_actions: [],
            open_blockers: [],
            evidence_refs: ['commit:local'],
          }
        }

        const cliBlockedVerifyRunner = async () => ({
          ok: false,
          exit_code: 7,
          command: 'aisaaskit project verify --json',
          stdout: JSON.stringify({
            ok: false,
            error: {
              code: 'CLI_VERSION_BLOCKED',
              message: 'Host CLI 0.7.5 < min_required 0.7.6',
            },
          }),
          stderr: '',
        })

        const summary = await runDaemonTick({
          client: srv.client,
          runnerId: 'runner-infra-7',
          smokeUrl: 'http://127.0.0.1:8787',
          autonomy: 'A2',
          env: 'sandbox',
          projectId: 'demo-site',
          executor: 'agy',
          maxItems: 4,
          maxConcurrent: 1,
          inMemoryStore: true,
          heartbeatIntervalMs: 0,
          worktreeBaseDir: wtBase,
          allowRemotePush: false,
          enforceEvidenceGateOnMock: true,
          collectSkills: () => ({ cli_version: '0.7.6', skills: [], plugins: {} }),
          agyRunner: makeCommitAgyRunner,
          hostVerifyRunner: cliBlockedVerifyRunner,
        })

        expect(summary.items_processed).toBe(2)
        // CRITICAL: Repo breaker MUST NEVER be incremented on CLI_VERSION_BLOCKED!
        expect(srv.repoBreakerReports).toHaveLength(0)

        // Both tickets must be routed to `blocked` with `[Runner Infra Blocked: CLI_VERSION_BLOCKED]`
        expect(srv.ticketPatches.length).toBeGreaterThanOrEqual(2)
        for (const patch of srv.ticketPatches) {
          expect(patch.body.status).toBe('blocked')
          expect(String(patch.body.note)).toContain('[Runner Infra Blocked: CLI_VERSION_BLOCKED]')
          expect(String(patch.body.note)).not.toContain('[Independent Verifier]')
        }
      } finally {
        await srv.close()
      }
    })
  })

  describe('Fix 3: parseAgyJsonOutput hardening & domain verdict vs CLI crash classification', () => {
    it('extracts object errors (code + message) and marks process_ok=false', () => {
      const parsed = parseAgyJsonOutput(
        JSON.stringify({
          status: 'ERROR',
          error: {
            code: 'QUOTA_EXCEEDED',
            message: 'Daily model quota reached',
          },
        }),
        {
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          mode: 'scoped_repair',
          command: 'agy -p <prompt>',
          durationMs: 120,
          exitCode: 0,
        },
      )

      expect(parsed.ok).toBe(false)
      expect(parsed.process_ok).toBe(false)
      expect(parsed.domain_verdict_failed).toBe(false)
      expect(parsed.verdict).toBe('failed')
      expect(parsed.error).toContain('QUOTA_EXCEEDED: Daily model quota reached')
    })

    it('uses balanced-brace scanner so prose containing {snippets} and earlier JSON blocks do not corrupt final structured JSON', () => {
      const responseText = [
        'I checked `src/app.ts` where template has stray { and snippet `{ foo: bar }` and config {"debug": true}.',
        'Also saw a code fence:',
        '```ts',
        'const cfg = { retries: 3, header: "{x}" }',
        '```',
        'Final structured result:',
        '{"verdict": "failed", "resolution": "blocked", "summary": "Blocked by active A/B test {exp-42}", "open_blockers": ["Active checkout A/B experiment exp-42"]}',
      ].join('\n')

      const parsed = parseAgyJsonOutput(
        JSON.stringify({
          response: responseText,
          duration_seconds: 4.2,
          usage: { input_tokens: 500, output_tokens: 120 },
        }),
        {
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          mode: 'scoped_repair',
          command: 'agy -p <prompt>',
          durationMs: 100,
          exitCode: 0,
        },
      )

      expect(parsed.process_ok).toBe(true)
      expect(parsed.domain_verdict_failed).toBe(true)
      expect(parsed.ok).toBe(false)
      expect(parsed.verdict).toBe('failed')
      expect(parsed.resolution).toBe('blocked')
      expect(parsed.summary).toBe('Blocked by active A/B test {exp-42}')
      expect(parsed.open_blockers).toEqual(['Active checkout A/B experiment exp-42'])
      expect(parsed.error).toBeUndefined()
    })

    it('prefers fenced json block with verdict/resolution/summary over earlier prose braces', () => {
      const responseText = [
        'Inspected {env} and saw {"stale": 1}.',
        '```json',
        '{"verdict": "passed", "resolution": "fixed", "summary": "Updated pricing copy", "open_blockers": []}',
        '```',
      ].join('\n')

      const parsed = parseAgyJsonOutput(
        JSON.stringify({ response: responseText }),
        {
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          mode: 'scoped_repair',
          command: 'agy -p <prompt>',
          durationMs: 80,
          exitCode: 0,
        },
      )

      expect(parsed.ok).toBe(true)
      expect(parsed.process_ok).toBe(true)
      expect(parsed.domain_verdict_failed).toBe(false)
      expect(parsed.verdict).toBe('passed')
      expect(parsed.resolution).toBe('fixed')
      expect(parsed.summary).toBe('Updated pricing copy')
    })

    it('emits valid non-CLI failure_category + agent_verdict_failed (no agy_exit_0 or synthetic agy_execution_failed) on both standalone ticket and action item when exitCode=0 & verdict=failed', async () => {
      const srv = await startMockConsoleServer({
        tickets: [
          {
            ticket_id: 'tk-verdict-fail',
            project_id: 'demo-site',
            env: 'sandbox',
            type: 'bug',
            status: 'ready',
            priority: 'P2',
            title: 'Investigate checkout CTA',
            description: 'Diagnose CTA drop',
            thread_seq: 1,
            symptoms: [],
          },
        ],
        actionItems: [
          {
            item_id: 'ai-verdict-fail',
            project_id: 'demo-site',
            env: 'sandbox',
            kind: 'finding',
            status: 'open',
            severity: 'P2',
            autonomy_level: 'A2',
            dispatchable: true,
            title: 'Action item blocked by active A/B test',
            summary: 'Check experiment window',
            payload: { action_kind: 'diagnose' },
          },
        ],
      })

      try {
        const domainBlockedResult = parseAgyJsonOutput(
          JSON.stringify({
            response: JSON.stringify({
              verdict: 'failed',
              resolution: 'blocked',
              summary: 'Active A/B experiment exp-99 prevents checkout mutation',
              open_blockers: ['Active A/B experiment exp-99 running until 2027-01-05'],
              verified_facts: ['Confirmed exp-99 is live'],
            }),
          }),
          {
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'read_only_diagnose',
            command: 'agy -p <prompt>',
            durationMs: 200,
            exitCode: 0,
          },
        )

        const summary = await runDaemonTick({
          client: srv.client,
          runnerId: 'runner-verdict-fail',
          smokeUrl: 'http://127.0.0.1:8787',
          autonomy: 'A2',
          env: 'sandbox',
          projectId: 'demo-site',
          executor: 'agy',
          maxItems: 4,
          maxConcurrent: 1,
          inMemoryStore: true,
          heartbeatIntervalMs: 0,
          collectSkills: () => ({ cli_version: '0.7.6', skills: [], plugins: {} }),
          agyRunner: async () => domainBlockedResult,
        })

        expect(summary.items_processed).toBe(2)

        const execLogs = srv.loopLogs.filter(
          (l) => l.step_id === 'agy_readonly_diagnose' || l.step_id === 'agy_scoped_repair',
        )
        expect(execLogs).toHaveLength(2)
        for (const log of execLogs) {
          expect(log.failure_category).not.toBe('tool_or_cli_error')
          expect(FailureCategorySchema.safeParse(log.failure_category).success).toBe(true)
          expect(log.failure_code).toBe('agent_verdict_failed')
          expect(log.failure_code).not.toContain('_exit_0')
        }

        expect(srv.handoffs).toHaveLength(2)
        for (const ho of srv.handoffs) {
          const blockers = ho.body.open_blockers as string[]
          expect(blockers).toEqual(['Active A/B experiment exp-99 running until 2027-01-05'])
          expect(blockers).not.toContain('agy_execution_failed')
        }
      } finally {
        await srv.close()
      }
    })

    it('falls back to concise summary (never agy_execution_failed) when domain verdict fails with empty open_blockers', async () => {
      const srv = await startMockConsoleServer({
        tickets: [
          {
            ticket_id: 'tk-verdict-empty-blockers',
            project_id: 'demo-site',
            env: 'sandbox',
            type: 'bug',
            status: 'ready',
            priority: 'P2',
            title: 'Verify landing page conversion gate',
            description: 'Check precondition',
            thread_seq: 1,
            symptoms: [],
          },
        ],
      })

      try {
        const domainFailNoBlockers = parseAgyJsonOutput(
          JSON.stringify({
            response: JSON.stringify({
              verdict: 'failed',
              resolution: 'needs_review',
              summary: 'Staging dataset has insufficient sample size (<100 sessions)',
              open_blockers: [],
            }),
          }),
          {
            model: 'gemini-4-neon-medium',
            effort: 'medium',
            mode: 'read_only_diagnose',
            command: 'agy -p <prompt>',
            durationMs: 120,
            exitCode: 0,
          },
        )

        await runDaemonTick({
          client: srv.client,
          runnerId: 'runner-verdict-empty',
          smokeUrl: 'http://127.0.0.1:8787',
          autonomy: 'A2',
          env: 'sandbox',
          projectId: 'demo-site',
          executor: 'agy',
          inMemoryStore: true,
          heartbeatIntervalMs: 0,
          collectSkills: () => ({ cli_version: '0.7.6', skills: [], plugins: {} }),
          agyRunner: async () => domainFailNoBlockers,
        })

        const execLog = srv.loopLogs.find(
          (l) => l.step_id === 'agy_readonly_diagnose' || l.step_id === 'agy_scoped_repair',
        )
        expect(execLog?.failure_category).toBe('evaluation_drift')
        expect(execLog?.failure_code).toBe('agent_verdict_failed')

        expect(srv.handoffs).toHaveLength(1)
        const blockers = srv.handoffs[0]!.body.open_blockers as string[]
        expect(blockers).toEqual(['Staging dataset has insufficient sample size (<100 sessions)'])
        expect(blockers).not.toContain('agy_execution_failed')
      } finally {
        await srv.close()
      }
    })

    it('still emits tool_or_cli_error + agy_exit_1 + error blocker when CLI process actually crashes', async () => {
      const srv = await startMockConsoleServer({
        tickets: [
          {
            ticket_id: 'tk-real-crash',
            project_id: 'demo-site',
            env: 'sandbox',
            type: 'bug',
            status: 'ready',
            priority: 'P2',
            title: 'Real CLI crash test',
            description: 'Crash test',
            thread_seq: 1,
            symptoms: [],
          },
        ],
      })

      try {
        const crashResult = parseAgyJsonOutput('', {
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          mode: 'scoped_repair',
          command: 'agy -p <prompt>',
          durationMs: 50,
          exitCode: 1,
          stderr: 'Segmentation fault',
        })

        expect(crashResult.process_ok).toBe(false)
        expect(crashResult.domain_verdict_failed).toBe(false)

        await runDaemonTick({
          client: srv.client,
          runnerId: 'runner-real-crash',
          smokeUrl: 'http://127.0.0.1:8787',
          autonomy: 'A2',
          env: 'sandbox',
          projectId: 'demo-site',
          executor: 'agy',
          inMemoryStore: true,
          heartbeatIntervalMs: 0,
          collectSkills: () => ({ cli_version: '0.7.6', skills: [], plugins: {} }),
          agyRunner: async () => crashResult,
        })

        const execLog = srv.loopLogs.find(
          (l) => l.step_id === 'agy_readonly_diagnose' || l.step_id === 'agy_scoped_repair',
        )
        expect(execLog).toBeDefined()
        expect(execLog?.failure_category).toBe('tool_or_cli_error')
        expect(execLog?.failure_code).toBe('agy_exit_1')

        expect(srv.handoffs).toHaveLength(1)
        const blockers = srv.handoffs[0]!.body.open_blockers as string[]
        expect(blockers.some((b) => b.includes('Segmentation fault'))).toBe(true)
      } finally {
        await srv.close()
      }
    })
  })

  describe('Fix 4: [SDK Upgrade] repo routing mirror fix', () => {
    it('short-circuits isPlatformCliWorkItem=false for [SDK Upgrade] title or sdk_upgrade symptom', () => {
      expect(
        isPlatformCliWorkItem({
          project_id: 'aisaaskit',
          type: 'sdk_bug',
          title: '[SDK Upgrade] aisaaskit: bump @aisaaskit/core and @aisaaskit/kit to 0.7.6',
        }),
      ).toBe(false)

      expect(
        isPlatformCliWorkItem({
          project_id: 'aisaaskit',
          type: 'bug',
          title: 'Upgrade @aisaaskit/cli dependency',
          symptoms: ['sdk_upgrade'],
        }),
      ).toBe(false)

      // Genuine platform CLI/SDK tickets on project_id=aisaaskit still route to platform repo
      expect(
        isPlatformCliWorkItem({
          project_id: 'aisaaskit',
          type: 'sdk_bug',
          title: 'Fix @aisaaskit/cli project verify exit code 7',
        }),
      ).toBe(true)
    })

    it('routes [SDK Upgrade] aisaaskit to aisaaskit-site (not aisaas) and keeps non-platform concurrency scope', () => {
      const reposRoot = makeTempDir('patrol-repos-1228-')
      const platformRepo = join(reposRoot, 'aisaas')
      const siteRepo = join(reposRoot, 'aisaaskit-site')
      mkdirSync(platformRepo, { recursive: true })
      mkdirSync(siteRepo, { recursive: true })

      const appsConfigPath = join(reposRoot, 'apps.json')
      writeFileSync(
        appsConfigPath,
        JSON.stringify({
          apps: {
            aisaaskit: { app_id: 'aisaaskit', local_dir: siteRepo },
          },
        }),
        'utf8',
      )

      const upgradeDir = resolveProjectLocalDir('aisaaskit', {
        reposRootDir: reposRoot,
        appsConfigPath,
        workItemMeta: {
          type: 'sdk_bug',
          title: '[SDK Upgrade] aisaaskit: update @aisaaskit/kit to 0.7.6',
          symptoms: ['sdk_upgrade'],
        },
      })
      expect(upgradeDir).toBe(siteRepo)

      const platformDir = resolveProjectLocalDir('aisaaskit', {
        reposRootDir: reposRoot,
        appsConfigPath,
        workItemMeta: {
          type: 'sdk_bug',
          title: 'Fix @aisaaskit/cli deploy push retry',
        },
      })
      expect(platformDir).toBe(platformRepo)

      expect(
        resolveConcurrencyScopeKey({
          project_id: 'aisaaskit',
          title: '[SDK Upgrade] aisaaskit',
          symptoms: ['sdk_upgrade'],
        }),
      ).toBe('aisaaskit')
    })
  })
})
