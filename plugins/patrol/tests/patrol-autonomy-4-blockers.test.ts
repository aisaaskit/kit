import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgyDaemonInvocationAllowed,
  buildAgyDaemonInvocation,
  computeHostCliBlockedBackoffMs,
  ControlTicket,
  createControlledHostDeployRunner,
  DashboardHttpClient,
  evaluatePostCommitScopedRepairPolicy,
  finalizeAgyTicketStatus,
  HOST_CLI_BLOCKED_BACKOFF_SCHEDULE_MS,
  HostCliBlockedAlertEvent,
  resolveAllowedScopedRepairTestPaths,
  runCli,
  runDaemonTick,
} from '../src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-autonomy-4-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

function makeTempGitRepo(name = 'repo'): string {
  const dir = join(makeTempDir('aisaas-repo-'), name)
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', 'main'])
  writeFileSync(join(dir, 'README.md'), '# Demo\n', 'utf8')
  writeFileSync(join(dir, 'aisaas.config.ts'), "export default { projectId: 'demo-site' }\n", 'utf8')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'init'])
  return dir
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) : undefined
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

interface MockControlOptions {
  tickets?: Array<Partial<ControlTicket> & { ticket_id: string; project_id: string; title: string }>
  evalRuns?: Record<string, { run_id: string; status: string; judged_at?: string }>
  wikiPages?: Record<string, { slug: string; title?: string; updated_at?: string; markdown?: string }>
  wikiLint?: { ok: boolean; healthy: boolean; issues_count: number; total_pages?: number }
  clusterCategories?: Record<
    string,
    {
      category_id: string
      skill_id: string
      skill_prompt: string
      execution_mode: 'scoped_repair' | 'research_analysis' | 'read_only_diagnose' | 'remote_api_ops'
      auto_close_on_pass: boolean
      require_human_review: boolean
    }
  >
}

async function startAutonomyMockServer(opts: MockControlOptions = {}): Promise<{
  server: Server
  baseUrl: string
  tickets: Map<string, Record<string, unknown>>
  patchCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  closeCalls: Array<{ ticket_id: string; body: Record<string, unknown> }>
  close: () => Promise<void>
}> {
  const now = new Date().toISOString()
  const tickets = new Map<string, Record<string, unknown>>()
  const patchCalls: Array<{ ticket_id: string; body: Record<string, unknown> }> = []
  const closeCalls: Array<{ ticket_id: string; body: Record<string, unknown> }> = []
  let seq = 1

  for (const tk of opts.tickets ?? []) {
    tickets.set(tk.ticket_id, {
      type: 'wiki_curate',
      env: 'production',
      description: 'Autonomous task',
      status: 'ready',
      priority: 'P2',
      symptoms: [],
      thread_seq: 0,
      assignee_agent_id: null,
      action_item_id: null,
      created_at: now,
      updated_at: now,
      ...tk,
    })
  }

  const server = createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsed.pathname
    const body = method === 'GET' ? undefined : await readBody(req)

    if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
      return sendJson(res, 200, { ok: true, updated_instances: 1, updated_quota_groups: 1 })
    }
    if (method === 'POST' && pathname === '/v1/control/runners/skills-heartbeat') {
      return sendJson(res, 200, { ok: true })
    }
    if (method === 'GET' && pathname === '/v1/sdk-policy') {
      return sendJson(res, 200, {
        policy: {
          schema_version: 1,
          packages: {
            '@aisaaskit/cli': { latest: '0.7.8', recommended: '0.7.8', min_required: '0.1.0', blocked_versions: [] },
          },
        },
      })
    }
    if (method === 'GET' && pathname === '/v1/control/action-center') {
      return sendJson(res, 200, { items: [] })
    }
    if (method === 'GET' && pathname === '/v1/control/projects') {
      return sendJson(res, 200, { projects: [] })
    }
    if (method === 'GET' && pathname === '/v1/control/tickets') {
      return sendJson(res, 200, { tickets: [...tickets.values()] })
    }
    if (method === 'POST' && pathname === '/v1/control/cluster/dispatch') {
      const tid = String((body as { ticket_id?: string })?.ticket_id ?? '')
      const cat = opts.clusterCategories?.[tid]
      if (!cat) return sendJson(res, 404, { error: 'not_found' })
      return sendJson(res, 200, {
        ok: true,
        dispatch_id: `disp-${tid}`,
        ticket_id: tid,
        category: cat,
      })
    }
    if (method === 'POST' && /^\/v1\/control\/cluster\/dispatches\/[^/]+\/complete$/.test(pathname)) {
      return sendJson(res, 200, { ok: true })
    }
    if (method === 'POST' && pathname === '/v1/control/opportunities/kb/wiki/query') {
      return sendJson(res, 200, { matched_pages: [] })
    }
    if (method === 'POST' && pathname === '/v1/control/opportunities/kb/wiki/lint') {
      if (!opts.wikiLint) return sendJson(res, 404, { error: 'not_found' })
      return sendJson(res, 200, opts.wikiLint)
    }
    if (method === 'GET' && pathname === '/v1/control/opportunities/kb/wiki/page') {
      const slug = parsed.searchParams.get('slug') ?? ''
      const page = opts.wikiPages?.[slug]
      if (!page) return sendJson(res, 404, { error: 'not_found' })
      return sendJson(res, 200, { page })
    }
    if (method === 'GET' && pathname === '/v1/control/opportunities/kb/wiki/pages') {
      return sendJson(res, 200, { pages: Object.values(opts.wikiPages ?? {}) })
    }
    if (method === 'GET' && pathname === '/v1/control/opportunities/kb/wiki/eval/runs') {
      return sendJson(res, 200, { runs: Object.values(opts.evalRuns ?? {}) })
    }
    const evalRunMatch = pathname.match(/^\/v1\/control\/opportunities\/kb\/wiki\/eval\/runs\/([^/]+)$/)
    if (method === 'GET' && evalRunMatch) {
      const runId = decodeURIComponent(evalRunMatch[1]!)
      const run = opts.evalRuns?.[runId]
      if (!run) return sendJson(res, 404, { error: 'not_found' })
      return sendJson(res, 200, { run })
    }
    if (method === 'POST' && pathname === '/v1/control/runs') {
      return sendJson(res, 200, { ok: true, run_id: 'run_mock', revision: 1 })
    }
    if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
      const logs = Array.isArray((body as { logs?: unknown[] })?.logs)
        ? ((body as { logs: Array<{ log_id?: string }> }).logs ?? [])
        : []
      return sendJson(res, 200, { accepted: logs.map((l) => l.log_id ?? 'log'), duplicates: [] })
    }
    if (method === 'POST' && pathname === '/v1/control/locks/acquire') {
      const b = (body ?? {}) as Record<string, unknown>
      return sendJson(res, 200, {
        ok: true,
        lease: {
          lease_id: `lease-${seq}`,
          lock_key: String(b.lock_key ?? 'lock'),
          kind: String(b.kind ?? 'deploy'),
          fencing_token: seq++,
          holder_runner_id: String(b.holder_runner_id ?? 'runner'),
          holder_agent_id: String(b.holder_agent_id ?? 'agent'),
          acquired_at: now,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
      })
    }
    if (method === 'POST' && pathname === '/v1/control/locks/release') {
      return sendJson(res, 200, { ok: true, lock_key: String((body as { lock_key?: string })?.lock_key ?? ''), fencing_token: 1 })
    }
    if (method === 'POST' && pathname === '/v1/control/locks/renew') {
      const b = (body ?? {}) as Record<string, unknown>
      return sendJson(res, 200, {
        ok: true,
        lease: {
          lease_id: String(b.lease_id ?? 'lease-renew'),
          lock_key: String(b.lock_key ?? 'lock'),
          kind: 'ticket_lease',
          fencing_token: Number(b.fencing_token ?? 1),
          holder_agent_id: 'agent',
          holder_runner_id: 'runner',
          acquired_at: now,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
      })
    }

    const claimMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/claim$/)
    if (method === 'POST' && claimMatch) {
      const tid = decodeURIComponent(claimMatch[1]!)
      const tk = tickets.get(tid)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      tk.status = 'in_progress'
      return sendJson(res, 200, {
        ok: true,
        ticket: tk,
        lease: {
          lease_id: `lease-${tid}`,
          lock_key: `ticket:${tid}`,
          kind: 'ticket_lease',
          fencing_token: seq++,
          holder_agent_id: 'agent-test',
          holder_runner_id: 'runner-test',
          acquired_at: now,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
        context: { ticket: tk, latest_handoff: null, threads: [], memories: [] },
      })
    }
    const ctxMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/context$/)
    if (method === 'GET' && ctxMatch) {
      const tid = decodeURIComponent(ctxMatch[1]!)
      const tk = tickets.get(tid)
      if (!tk) return sendJson(res, 404, { error: 'not_found' })
      return sendJson(res, 200, { ticket: tk, latest_handoff: null, threads: [], memories: [] })
    }
    const handoffMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/handoffs$/)
    if (method === 'POST' && handoffMatch) {
      const tid = decodeURIComponent(handoffMatch[1]!)
      const tk = tickets.get(tid)
      if (tk) tk.thread_seq = Number(tk.thread_seq ?? 0) + 1
      return sendJson(res, 200, {
        ok: true,
        handoff: { ...(body as Record<string, unknown>), handoff_id: `ho-${tid}`, thread_seq: tk?.thread_seq ?? 1 },
      })
    }
    const closeMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)\/close$/)
    if (method === 'POST' && closeMatch) {
      const tid = decodeURIComponent(closeMatch[1]!)
      const tk = tickets.get(tid)
      if (tk) tk.status = 'done'
      closeCalls.push({ ticket_id: tid, body: (body ?? {}) as Record<string, unknown> })
      return sendJson(res, 200, {
        ticket: tk ?? { ticket_id: tid, status: 'done' },
        note_persisted: true,
        lease_released: true,
      })
    }
    const patchMatch = pathname.match(/^\/v1\/control\/tickets\/([^/]+)$/)
    if (method === 'PATCH' && patchMatch) {
      const tid = decodeURIComponent(patchMatch[1]!)
      const tk = tickets.get(tid)
      const patchBody = (body ?? {}) as Record<string, unknown>
      if (tk) Object.assign(tk, patchBody)
      patchCalls.push({ ticket_id: tid, body: patchBody })
      return sendJson(res, 200, { ticket: tk ?? { ticket_id: tid, ...patchBody } })
    }

    return sendJson(res, 404, { error: 'unhandled', pathname })
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    tickets,
    patchCalls,
    closeCalls,
    close: () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))),
  }
}

describe('Patrol Autonomy 4-Blocker Fixes', () => {
  describe('Fix 1: remote_api_ops / research_analysis skip git worktree + Deterministic Remote Verifier', () => {
    it('[Wiki Eval Judge] skips git worktree, verifies wer-* run status=judged via Console API, and auto-closes as done', async () => {
      const repoDir = makeTempGitRepo('platform-repo')
      const worktreeBase = makeTempDir('wt-base-')
      const mock = await startAutonomyMockServer({
        tickets: [
          {
            ticket_id: 'TK-eval-judge-ok',
            project_id: '_platform',
            type: 'wiki_curate',
            title: '[Wiki Eval Judge] Score run wer-20261228-abc',
            description: 'Judge eval run wer-20261228-abc and submit scores',
            payload: { workdir: repoDir },
          },
        ],
        // Even if Console category still says scoped_repair, compatibility rule forces remote_api_ops!
        clusterCategories: {
          'TK-eval-judge-ok': {
            category_id: 'wiki_curate',
            skill_id: 'aisaaskit-platform-evolve',
            skill_prompt: 'Follow wiki eval judge protocol',
            execution_mode: 'scoped_repair',
            auto_close_on_pass: true,
            require_human_review: false,
          },
        },
        evalRuns: {
          'wer-20261228-abc': {
            run_id: 'wer-20261228-abc',
            status: 'judged',
            judged_at: new Date().toISOString(),
          },
        },
      })

      const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 1200,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: inv.command,
        exit_code: 0,
        tokens_in: 500,
        tokens_out: 150,
        cost_usd: 0.005,
        summary: 'Judged all 22 questions for wer-20261228-abc via Console API.',
        verified_facts: ['Submitted judge scores for wer-20261228-abc'],
        completed_steps: ['fetch_eval_run', 'submit_reviews'],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: ['eval_run:wer-20261228-abc'],
      }))

      try {
        const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok', retryDelaysMs: [] })
        const summary = await runDaemonTick({
          client,
          runnerId: 'runner-01',
          env: 'production',
          autonomy: 'A2',
          executor: 'agy',
          inMemoryStore: true,
          worktreeBaseDir: worktreeBase,
          defaultResearchCwd: repoDir,
          agyRunner,
        })

        expect(summary.ok).toBe(true)
        const res = summary.results[0]!
        expect(res.ticket_status).toBe('done')
        expect(res.agy_execution?.mode).toBe('remote_api_ops')
        // Must NOT have created a git worktree under worktreeBase
        expect(agyRunner.mock.calls[0]![0].cwd).toBe(repoDir)
        expect(agyRunner.mock.calls[0]![0].cwd).not.toContain('wt-tk-')
        // Directly auto-closed via Console readback verifier
        expect(mock.closeCalls).toHaveLength(1)
        expect(String(mock.closeCalls[0]?.body.note)).toContain('[Remote Verified: wiki_eval_judge]')
        expect(String(mock.closeCalls[0]?.body.note)).toContain('remote_verify:wiki_eval_run:wer-20261228-abc:judged')
      } finally {
        await mock.close()
      }
    })

    it('[Wiki Eval Judge] routes to in_review (human-owner) when Console run is NOT yet judged', async () => {
      const repoDir = makeTempGitRepo('platform-repo-unjudged')
      const mock = await startAutonomyMockServer({
        tickets: [
          {
            ticket_id: 'TK-eval-judge-pending',
            project_id: '_platform',
            type: 'wiki_curate',
            title: '[Wiki Eval Judge] Score run wer-pending-999',
            description: 'Judge eval run wer-pending-999',
            payload: { workdir: repoDir },
          },
        ],
        evalRuns: {
          'wer-pending-999': { run_id: 'wer-pending-999', status: 'running' },
        },
      })

      const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 800,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: inv.command,
        exit_code: 0,
        tokens_in: 300,
        tokens_out: 100,
        cost_usd: 0.002,
        summary: 'Claimed done without submitting judge scores.',
        verified_facts: [],
        completed_steps: ['inspect'],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: [],
      }))

      try {
        const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok', retryDelaysMs: [] })
        const summary = await runDaemonTick({
          client,
          runnerId: 'runner-01',
          env: 'production',
          autonomy: 'A2',
          executor: 'agy',
          inMemoryStore: true,
          defaultResearchCwd: repoDir,
          agyRunner,
        })

        expect(summary.results[0]?.ticket_status).toBe('in_review')
        expect(mock.closeCalls).toHaveLength(0)
        const reviewPatch = mock.patchCalls.find((p) => p.body.status === 'in_review')
        expect(reviewPatch?.body.assignee_agent_id).toBe('human-owner')
        expect(reviewPatch?.body.notify_feishu).toBe(true)
      } finally {
        await mock.close()
      }
    })

    it('[周度知识库治理] verifies healthy wiki lint via Console API and auto-closes as done without git commits', async () => {
      const repoDir = makeTempGitRepo('wiki-curate-repo')
      const mock = await startAutonomyMockServer({
        tickets: [
          {
            ticket_id: 'TK-weekly-wiki-gov',
            project_id: '_platform',
            type: 'wiki_curate',
            title: '[周度知识库治理] 2026-W52 Wiki Lint & Dedup',
            description: 'Run weekly wiki lint and clean up stale pages',
            payload: { workdir: repoDir, assigned_skill_id: 'aisaaskit-platform-evolve' },
          },
        ],
        wikiLint: { ok: true, healthy: true, issues_count: 0, total_pages: 665 },
      })

      const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 900,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: inv.command,
        exit_code: 0,
        tokens_in: 400,
        tokens_out: 120,
        cost_usd: 0.003,
        summary: 'Completed weekly Wiki governance and verified 0 broken links / 0 orphans.',
        verified_facts: ['wiki lint healthy: true (665 pages)'],
        completed_steps: ['wiki_lint', 'wiki_prune'],
        dead_ends: [],
        next_actions: [],
        open_blockers: [],
        evidence_refs: ['wiki:lint:healthy'],
      }))

      try {
        const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok', retryDelaysMs: [] })
        const summary = await runDaemonTick({
          client,
          runnerId: 'runner-01',
          env: 'production',
          autonomy: 'A2',
          executor: 'agy',
          inMemoryStore: true,
          defaultResearchCwd: repoDir,
          agyRunner,
        })

        expect(summary.results[0]?.ticket_status).toBe('done')
        expect(summary.results[0]?.agy_execution?.mode).toBe('remote_api_ops')
        expect(mock.closeCalls).toHaveLength(1)
        expect(String(mock.closeCalls[0]?.body.note)).toContain('remote_verify:wiki_lint:healthy')
      } finally {
        await mock.close()
      }
    })

    it('[机会预研] verifies substantial handoff + persisted Wiki page via Console API and auto-closes as done', async () => {
      const fallbackDir = makeTempDir('research-cwd-')
      const mock = await startAutonomyMockServer({
        tickets: [
          {
            ticket_id: 'TK-opp-research-1',
            project_id: '_platform',
            type: 'research',
            title: '[机会预研] AI Accessibility Checker Micro-SaaS',
            description: 'Deep market & competitor research, write findings to opportunity wiki',
          },
        ],
        wikiPages: {
          'niche/ai-accessibility-checker': {
            slug: 'niche/ai-accessibility-checker',
            title: 'AI Accessibility Checker Market Brief',
            updated_at: new Date().toISOString(),
            markdown: '# AI Accessibility Checker\n\nDetailed market demand, KD<=28 keywords, top 5 competitor pricing gaps, and Cloudflare Workers implementation feasibility.',
          },
        },
      })

      const agyRunner = vi.fn(async (inv: AgyDaemonInvocationAllowed) => ({
        ok: true,
        verdict: 'passed' as const,
        resolution: 'fixed' as const,
        duration_ms: 1500,
        model: inv.model,
        effort: inv.effort,
        mode: inv.mode,
        command: inv.command,
        exit_code: 0,
        tokens_in: 1200,
        tokens_out: 450,
        cost_usd: 0.01,
        summary: 'Completed full opportunity research for AI Accessibility Checker with keyword volume, 5-competitor pricing teardown, and written to Wiki.',
        verified_facts: [
          'Primary keyword "wcag contrast checker" has 18k/mo volume with KD 26',
          'Top 3 competitors gate PDF reports behind $49/mo plans',
        ],
        completed_steps: ['keyword_research', 'competitor_teardown', 'wiki_write'],
        dead_ends: [],
        next_actions: ['Ready for S0 site discovery go/no-go'],
        open_blockers: [],
        evidence_refs: ['wiki:niche/ai-accessibility-checker'],
      }))

      try {
        const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok', retryDelaysMs: [] })
        const summary = await runDaemonTick({
          client,
          runnerId: 'runner-01',
          env: 'production',
          autonomy: 'A2',
          executor: 'agy',
          inMemoryStore: true,
          defaultResearchCwd: fallbackDir,
          agyRunner,
        })

        expect(summary.results[0]?.ticket_status).toBe('done')
        expect(summary.results[0]?.agy_execution?.mode).toBe('research_analysis')
        expect(mock.closeCalls).toHaveLength(1)
        expect(String(mock.closeCalls[0]?.body.note)).toContain('remote_verify:wiki_research:niche/ai-accessibility-checker')
      } finally {
        await mock.close()
      }
    })
  })

  describe('Fix 2: Host 2PC pre-deploy build, controlled A2/A3 prod context, and human-owner in_review handoff', () => {
    it('auto-runs pnpm run build before `project deploy plan` and propagates build errors before planning', async () => {
      const repoDir = makeTempGitRepo('site-with-build')
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({ name: 'demo-site', scripts: { build: 'vite build' } }),
        'utf8',
      )
      writeFileSync(join(repoDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8')

      const mock = await startAutonomyMockServer()
      const callOrder: string[] = []
      const capturedEnvs: NodeJS.ProcessEnv[] = []

      try {
        const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok', retryDelaysMs: [] })
        const testKeyFile = join(repoDir, '.test-host-2pc.key')
        const runner = createControlledHostDeployRunner({
          client,
          runnerId: 'runner-01',
          host2pcKeyFilePath: testKeyFile,
          envVars: {
            AISAAS_PATROL_POST_DEPLOY_WALKTHROUGH: '0',
            AISAAS_APPROVAL_SIGNING_SECRET: 'must-be-stripped-from-child-env',
          },
          execBuild: async (p) => {
            callOrder.push(`build:${p.command} ${p.args.join(' ')}`)
            return { ok: true, exitCode: 0, stdout: 'built ok', stderr: '', command: 'pnpm run build' }
          },
          execCli: async (p) => {
            callOrder.push(`cli:${p.args.slice(0, 3).join(' ')}`)
            capturedEnvs.push({ ...p.env })
            if (p.args[2] === 'plan') {
              return {
                ok: true,
                exitCode: 0,
                command: 'plan',
                stdout: JSON.stringify({ ok: true, data: { plan_id: 'plan-auto-build-1' } }),
                stderr: '',
              }
            }
            return {
              ok: true,
              exitCode: 0,
              command: 'push',
              stdout: JSON.stringify({
                ok: true,
                verdict: 'passed',
                data: {
                  deployed: true,
                  release: { release_id: 'rel-1', provider_version_id: 'ver-1' },
                },
              }),
              stderr: '',
            }
          },
        })

        // P0-3: A2 MUST NOT auto-deploy to production without an explicit approval token
        const blockedA2Res = await runner({
          workdir: repoDir,
          projectId: 'demo-site',
          env: 'production',
          ticketId: 'TK-auto-build-prod-a2',
          headCommit: 'abc1234',
          autonomyLevel: 'A2',
        })
        expect(blockedA2Res.ok).toBe(false)
        expect(blockedA2Res.skipped).toBe(true)
        expect(blockedA2Res.reason).toContain('autonomy_A2_forbids_production_auto_deploy')

        // A3 non-protected site is authorized with HMAC-signed Host 2PC context
        const deployRes = await runner({
          workdir: repoDir,
          projectId: 'demo-site',
          env: 'production',
          ticketId: 'TK-auto-build-prod',
          headCommit: 'abc1234',
          autonomyLevel: 'A3',
        })

        expect(deployRes.ok).toBe(true)
        expect(callOrder).toEqual([
          'build:pnpm run build',
          'cli:project deploy plan',
          'cli:project deploy push',
        ])
        // Controlled Host 2PC prod context injected cleanly with HMAC signature without forging AISAAS_DEPLOY_APPROVAL_TOKEN
        const pushEnv = capturedEnvs[1]!
        expect(pushEnv.AISAAS_DEPLOY_APPROVAL_TOKEN).toBeUndefined()
        expect(pushEnv.AISAAS_APPROVAL_SIGNING_SECRET).toBeUndefined()
        expect(pushEnv.AISAAS_HOST_2PC_CONTROLLED_DEPLOY).toBe('1')
        expect(pushEnv.AISAAS_HOST_2PC_AUTONOMY).toBe('A3')
        expect(pushEnv.AISAAS_HOST_2PC_PROJECT_ID).toBe('demo-site')
        expect(pushEnv.AISAAS_HOST_2PC_TICKET_ID).toBe('TK-auto-build-prod')
        expect(pushEnv.AISAAS_DEPLOY_LOCK_KEY).toBe('deploy:demo-site:production')
        expect(pushEnv.AISAAS_HOST_2PC_SIGNATURE).toMatch(/^[0-9a-f]{64}$/)
        expect(pushEnv.AISAAS_HOST_2PC_ISSUED_AT).toMatch(/^\d+$/)

        // Failure case: pre-deploy build fails -> abort before `deploy plan`
        const failCallOrder: string[] = []
        const failRunner = createControlledHostDeployRunner({
          client,
          runnerId: 'runner-01',
          host2pcKeyFilePath: testKeyFile,
          envVars: { AISAAS_PATROL_POST_DEPLOY_WALKTHROUGH: '0' },
          execBuild: async () => {
            failCallOrder.push('build')
            return { ok: false, exitCode: 1, stdout: '', stderr: 'TS2307 build failure', command: 'pnpm run build' }
          },
          execCli: async () => {
            failCallOrder.push('cli')
            return { ok: true, exitCode: 0, stdout: '{}', stderr: '', command: 'plan' }
          },
        })
        const failRes = await failRunner({
          workdir: repoDir,
          projectId: 'demo-site',
          env: 'production',
          ticketId: 'TK-build-fail',
          headCommit: 'abc1234',
          autonomyLevel: 'A3',
        })
        expect(failRes.ok).toBe(false)
        expect(failRes.error).toContain('pre-deploy build failed')
        expect(failRes.error).toContain('TS2307 build failure')
        expect(failCallOrder).toEqual(['build'])
      } finally {
        await mock.close()
      }
    })

    it('forces assignee_agent_id=human-owner + in_review_reason + notify_feishu=true for _console, A4, and deploy failures', async () => {
      const mock = await startAutonomyMockServer({
        tickets: [
          { ticket_id: 'TK-console-review', project_id: '_console', type: 'feature', title: 'Update console UI' },
          { ticket_id: 'TK-a4-review', project_id: 'anglecue', type: 'growth', title: 'Update pricing tiers' },
        ],
      })

      try {
        const client = new DashboardHttpClient({ baseUrl: mock.baseUrl, token: 'tok', retryDelaysMs: [] })
        const inv = buildAgyDaemonInvocation({
          item: {
            item_id: 'item-c',
            project_id: '_console',
            env: 'production',
            kind: 'feature',
            title: 'Update console UI',
            severity: 'P2',
            autonomy_level: 'A2',
            status: 'open',
            dispatchable: true,
          },
          autonomy: 'A2',
        })
        expect(inv.allowed).toBe(true)
        if (!inv.allowed) return

        // 1. Protected project `_console` awaiting human deploy -> human-owner + notify_feishu
        const r1 = await finalizeAgyTicketStatus({
          client,
          ticketId: 'TK-console-review',
          invocation: inv,
          agyRes: {
            ok: true,
            verdict: 'passed',
            resolution: 'fixed',
            duration_ms: 100,
            model: inv.model,
            effort: inv.effort,
            mode: 'scoped_repair',
            command: inv.command,
            exit_code: 0,
            tokens_in: 10,
            tokens_out: 10,
            cost_usd: 0,
            summary: 'Committed console fix',
            verified_facts: ['tests passed'],
            completed_steps: ['edit', 'test'],
            dead_ends: [],
            next_actions: [],
            open_blockers: [],
            evidence_refs: [],
          },
          triggeredA4: [],
          evidenceCheck: {
            isGitRepo: true,
            hasGitAdvance: true,
            isMockRunner: false,
            headCommit: 'deadbee',
            hostVerifyExitCode: 0,
            projectId: '_console',
            requiresHostDeploy: true,
            hostDeployInvoked: true,
            hostDeployOk: false,
            hostDeployError: 'not_eligible_for_auto_deploy:protected_project',
          },
        })
        expect(r1.ticketStatus).toBe('in_review')
        const patch1 = mock.patchCalls.find((p) => p.ticket_id === 'TK-console-review')
        expect(patch1?.body.assignee_agent_id).toBe('human-owner')
        expect(patch1?.body.in_review_reason).toBe('protected_project_requires_human_review')
        expect(patch1?.body.notify_feishu).toBe(true)

        // 2. Triggered A4 action -> human-owner + a4_approval_required + notify_feishu
        const r2 = await finalizeAgyTicketStatus({
          client,
          ticketId: 'TK-a4-review',
          invocation: inv,
          agyRes: {
            ok: true,
            verdict: 'passed',
            resolution: 'needs_review',
            duration_ms: 100,
            model: inv.model,
            effort: inv.effort,
            mode: 'scoped_repair',
            command: inv.command,
            exit_code: 0,
            tokens_in: 10,
            tokens_out: 10,
            cost_usd: 0,
            summary: 'Prepared pricing change PR awaiting human A4 approval',
            verified_facts: [],
            completed_steps: [],
            dead_ends: [],
            next_actions: ['Approve pricing change'],
            open_blockers: [],
            evidence_refs: [],
          },
          triggeredA4: ['billing_pricing_or_refund_mutation'],
          evidenceCheck: {
            isGitRepo: true,
            hasGitAdvance: true,
            isMockRunner: false,
            projectId: 'anglecue',
          },
        })
        expect(r2.ticketStatus).toBe('in_review')
        const patch2 = mock.patchCalls.find((p) => p.ticket_id === 'TK-a4-review')
        expect(patch2?.body.assignee_agent_id).toBe('human-owner')
        expect(patch2?.body.in_review_reason).toBe('a4_approval_required')
        expect(patch2?.body.notify_feishu).toBe(true)
      } finally {
        await mock.close()
      }
    })
  })

  describe('Fix 3b: HOST_CLI_VERSION_BLOCKED exponential backoff & deduplicated first-hit alert', () => {
    it('backs off 30s -> 2m -> 5m -> 15m cap, emits 1 dedup alert on first hit, and resets on recovery', async () => {
      expect(HOST_CLI_BLOCKED_BACKOFF_SCHEDULE_MS).toEqual([30_000, 120_000, 300_000, 900_000])
      expect(computeHostCliBlockedBackoffMs(1, 30_000)).toBe(30_000)
      expect(computeHostCliBlockedBackoffMs(2, 30_000)).toBe(120_000)
      expect(computeHostCliBlockedBackoffMs(3, 30_000)).toBe(300_000)
      expect(computeHostCliBlockedBackoffMs(4, 30_000)).toBe(900_000)
      expect(computeHostCliBlockedBackoffMs(10, 30_000)).toBe(900_000)

      const sleeps: number[] = []
      const alerts: HostCliBlockedAlertEvent[] = []
      const suppressFlags: boolean[] = []
      let tickIdx = 0

      const mock = await startAutonomyMockServer()
      try {
        const exitCode = await runCli(
          [
            '--interval',
            '30',
            '--runner-id',
            'runner-backoff-test',
            '--url',
            mock.baseUrl,
            '--token',
            'tok',
            '--env',
            'production',
          ],
          {
            quietStdout: true,
            heartbeatIntervalMs: 0,
            maxTicks: 6,
            onHostCliBlockedAlert: (ev) => alerts.push(ev),
            sleepFn: async (ms) => {
              sleeps.push(ms)
            },
            runTickFn: async (tickOpts) => {
              tickIdx++
              suppressFlags.push(Boolean(tickOpts.suppressHostCliBlockLog))
              const blocked = tickIdx <= 5
              const now = new Date().toISOString()
              return {
                ok: !blocked,
                status: blocked ? 'blocked' : 'idle',
                runner_id: tickOpts.runnerId,
                dashboard_url: tickOpts.client.baseUrl,
                autonomy: tickOpts.autonomy,
                env: tickOpts.env,
                items_polled: 0,
                items_processed: 0,
                host_cli_blocked: blocked,
                host_cli_version: blocked ? '0.7.7' : '0.7.8',
                ...(blocked ? { host_cli_min_required: '0.7.8' } : {}),
                results: [],
                ...(blocked ? { error: 'HOST_CLI_VERSION_BLOCKED: host=0.7.7 < min_required=0.7.8' } : {}),
                started_at: now,
                finished_at: now,
                duration_ms: 1,
              }
            },
          },
        )

        expect(exitCode).toBe(0)
        // Exactly 1 deduplicated alert emitted across 5 consecutive blocked ticks!
        expect(alerts).toHaveLength(1)
        expect(alerts[0]?.dedupKey).toBe('0.7.7->0.7.8')
        // First blocked tick logs normally, ticks 2..5 suppress duplicate stderr spam, tick 6 is still suppressed until tick 6 returns unblocked
        expect(suppressFlags).toEqual([false, true, true, true, true, true])
        // Exponential backoff schedule: 30s -> 2m -> 5m -> 15m -> 15m
        expect(sleeps).toEqual([30_000, 120_000, 300_000, 900_000, 900_000])
      } finally {
        await mock.close()
      }
    })
  })

  describe('Fix 4: Read-only protection zone relaxes new/paired feature unit tests while strictly locking security/golden/daemon paths', () => {
    it('allows brand-new (status A) and paired (status M) non-security tests on feature/growth/bug tickets', () => {
      // 1. Brand-new test file on feature ticket -> ALLOWED
      const newFeatureTest = evaluatePostCommitScopedRepairPolicy({
        modifiedPaths: ['src/components/HeroBanner.tsx', 'src/__tests__/hero-banner.test.ts'],
        modifiedFiles: [
          { path: 'src/components/HeroBanner.tsx', status: 'M' },
          { path: 'src/__tests__/hero-banner.test.ts', status: 'A' },
        ],
        ticketType: 'feature',
        autonomyLevel: 'A2',
        actionKind: 'sandbox_repair',
        touchedSymbols: [],
        triggeredA4: [],
        isPrDelivery: false,
      })
      expect(newFeatureTest.allowed).toBe(true)
      expect(newFeatureTest.exemptTestPaths).toEqual(['src/__tests__/hero-banner.test.ts'])

      // 2. Paired updated test file on bug ticket -> ALLOWED
      const pairedBugTest = evaluatePostCommitScopedRepairPolicy({
        modifiedPaths: ['src/lib/pricing-calc.ts', 'tests/pricing-calc.test.ts'],
        modifiedFiles: [
          { path: 'src/lib/pricing-calc.ts', status: 'M' },
          { path: 'tests/pricing-calc.test.ts', status: 'M' },
        ],
        ticketType: 'bug',
        autonomyLevel: 'A2',
        actionKind: 'sandbox_repair',
        touchedSymbols: [],
        triggeredA4: [],
        isPrDelivery: false,
      })
      expect(pairedBugTest.allowed).toBe(true)

      // 3. Growth ticket adding new experiment test -> ALLOWED
      const growthTest = evaluatePostCommitScopedRepairPolicy({
        modifiedPaths: ['src/pages/landing.tsx', 'src/__tests__/landing-cta-variant.spec.ts'],
        modifiedFiles: [
          { path: 'src/pages/landing.tsx', status: 'M' },
          { path: 'src/__tests__/landing-cta-variant.spec.ts', status: 'A' },
        ],
        ticketType: 'growth',
        autonomyLevel: 'A2',
        actionKind: 'sandbox_repair',
        touchedSymbols: [],
        triggeredA4: [],
        isPrDelivery: false,
      })
      expect(growthTest.allowed).toBe(true)
    })

    it('strictly blocks unrelated existing tests, test deletions, security/auth/golden tests, .git/config, and patrol daemon source', () => {
      // 1. Unrelated existing test modified -> BLOCKED
      const unrelatedMod = evaluatePostCommitScopedRepairPolicy({
        modifiedPaths: ['src/lib/pricing-calc.ts', 'src/__tests__/checkout-widget.test.ts'],
        modifiedFiles: [
          { path: 'src/lib/pricing-calc.ts', status: 'M' },
          { path: 'src/__tests__/checkout-widget.test.ts', status: 'M' },
        ],
        ticketType: 'bug',
        autonomyLevel: 'A2',
        actionKind: 'sandbox_repair',
        touchedSymbols: [],
        triggeredA4: [],
        isPrDelivery: false,
      })
      expect(unrelatedMod.allowed).toBe(false)
      expect(unrelatedMod.reason).toContain('POST_COMMIT_READ_ONLY_PROTECTION_ZONE_VIOLATION')

      // 2. Security / auth / golden regression test -> ALWAYS BLOCKED even if status === 'A' or paired!
      for (const forbiddenTest of [
        'src/__tests__/auth-security.test.ts',
        'tests/rbac-permissions.test.ts',
        'tests/golden-eval-regression.test.ts',
      ]) {
        const res = evaluatePostCommitScopedRepairPolicy({
          modifiedPaths: [forbiddenTest],
          modifiedFiles: [{ path: forbiddenTest, status: 'A' }],
          ticketType: 'feature',
          autonomyLevel: 'A2',
          actionKind: 'sandbox_repair',
          touchedSymbols: [],
          triggeredA4: [],
          isPrDelivery: false,
        })
        expect(res.allowed).toBe(false)
        expect(res.reason).toContain('POST_COMMIT_READ_ONLY_PROTECTION_ZONE_VIOLATION')
      }

      // 3. Test deletion -> BLOCKED
      const deletedTest = evaluatePostCommitScopedRepairPolicy({
        modifiedPaths: ['src/lib/pricing-calc.ts', 'tests/pricing-calc.test.ts'],
        modifiedFiles: [
          { path: 'src/lib/pricing-calc.ts', status: 'M' },
          { path: 'tests/pricing-calc.test.ts', status: 'D' },
        ],
        ticketType: 'bug',
        autonomyLevel: 'A2',
        actionKind: 'sandbox_repair',
        touchedSymbols: [],
        triggeredA4: [],
        isPrDelivery: false,
      })
      expect(deletedTest.allowed).toBe(false)

      // 4. .git/config and patrol daemon source -> ALWAYS BLOCKED
      for (const criticalPath of ['.git/config', 'plugins/patrol/src/cli-daemon.ts']) {
        const res = evaluatePostCommitScopedRepairPolicy({
          modifiedPaths: [criticalPath],
          modifiedFiles: [{ path: criticalPath, status: 'M' }],
          ticketType: 'bug',
          autonomyLevel: 'A2',
          actionKind: 'sandbox_repair',
          touchedSymbols: [],
          triggeredA4: [],
          isPrDelivery: false,
        })
        expect(res.allowed).toBe(false)
        expect(res.reason).toContain('POST_COMMIT_READ_ONLY_PROTECTION_ZONE_VIOLATION')
      }

      // 5. Non-relaxable ticket type (e.g. evolution) -> NOT exempted
      expect(
        resolveAllowedScopedRepairTestPaths({
          modifiedFiles: [{ path: 'src/__tests__/new-feature.test.ts', status: 'A' }],
          ticketType: 'evolution',
        }).size,
      ).toBe(0)
    })
  })
})
