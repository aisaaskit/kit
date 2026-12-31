import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgyDaemonInvocationAllowed,
  AgyExecutionResult,
  ControlActionItem,
  DashboardHttpClient,
  OrchestratorStore,
  evaluateScopedRepairEvidenceGate,
  filterPolledActionItemsByLinkedTicketStatus,
  finalizeAgyTicketStatus,
  hydrateWikiKnowledgeForWorkItem,
  resolveInReviewHumanHandoff,
  runDaemonTick,
  verifyScopedZeroDiffRemoteEvidence,
} from '../src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-ghost-fix-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makePassedAgyResult(overrides: Partial<AgyExecutionResult> = {}): AgyExecutionResult {
  return {
    ok: true,
    process_ok: true,
    verdict: 'passed',
    resolution: 'fixed',
    model: 'gemini-4-neon-medium',
    effort: 'medium',
    mode: 'scoped_repair',
    duration_ms: 1200,
    tokens_in: 400,
    tokens_out: 200,
    cost_usd: 0.01,
    exit_code: 0,
    command: 'agy -p ...',
    summary: 'Completed verification cleanly.',
    verified_facts: ['Verified state'],
    completed_steps: ['Executed checks'],
    dead_ends: [],
    next_actions: [],
    open_blockers: [],
    evidence_refs: ['check:ok'],
    ...overrides,
  }
}

function makeInvocation(
  overrides: Partial<AgyDaemonInvocationAllowed> = {},
): AgyDaemonInvocationAllowed {
  return {
    allowed: true,
    effective_autonomy: 'A2',
    autonomy_decision: {
      allowed: true,
      effective_level: 'A2',
      decision: 'auto_approved',
      reasons: [],
    },
    mode: 'scoped_repair',
    harness: 'agy',
    vendor_family: 'google',
    command: 'agy',
    args: ['-p', 'prompt', '--model', 'gemini-4-neon-medium', '--effort', 'medium'],
    env: {},
    prompt: 'prompt',
    model: 'gemini-4-neon-medium',
    effort: 'medium',
    agent_id: 'runner-agy-coder-neon-01',
    model_profile_id: 'gemini-4-neon-medium',
    ...overrides,
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return {}
  }
}

describe('Patrol Autonomy Audit P0/P1/P2 Fixes (2026-12-31)', () => {
  describe('P0: Fail-closed missing_local_repo gate (no-git-repo ghost delivery closure)', () => {
    it('blocks scoped_repair auto-close when isGitRepo=false and returns missing_local_repo', () => {
      const agyRes = makePassedAgyResult()
      const gateWithHostDeploy = evaluateScopedRepairEvidenceGate({
        agyRes,
        mode: 'scoped_repair',
        evidenceCheck: {
          isGitRepo: false,
          hasGitAdvance: false,
          isMockRunner: false,
          projectId: 'intakechase',
          requiresHostDeploy: true,
        },
      })
      expect(gateWithHostDeploy.verified).toBe(false)
      expect(gateWithHostDeploy.errorCode).toBe('missing_local_repo')
      expect(gateWithHostDeploy.reason).toContain('missing_local_repo')

      const gateScopedWithoutFlag = evaluateScopedRepairEvidenceGate({
        agyRes,
        mode: 'scoped_repair',
        evidenceCheck: {
          isGitRepo: false,
          hasGitAdvance: false,
          isMockRunner: false,
          projectId: 'intakechase',
          requiresHostDeploy: false,
        },
      })
      expect(gateScopedWithoutFlag.verified).toBe(false)
      expect(gateScopedWithoutFlag.errorCode).toBe('missing_local_repo')
    })

    it('routes scoped_repair with isGitRepo=false to in_review (human-owner) instead of closeTicket(done)', async () => {
      const closeTicket = vi.fn(async () => ({ lease_released: true }))
      const updateTicket = vi.fn(async () => ({}))
      const client = {
        closeTicket,
        updateTicket,
      } as unknown as DashboardHttpClient

      const res = await finalizeAgyTicketStatus({
        client,
        ticketId: 'TK-ghost-intakechase',
        invocation: makeInvocation({ mode: 'scoped_repair' }),
        agyRes: makePassedAgyResult({ summary: 'Claimed fixed without local repo' }),
        triggeredA4: [],
        evidenceCheck: {
          isGitRepo: false,
          hasGitAdvance: false,
          isMockRunner: false,
          mode: 'scoped_repair',
          projectId: 'intakechase',
          requiresHostDeploy: true,
        },
      })

      expect(res.ticketStatus).toBe('in_review')
      expect(closeTicket).not.toHaveBeenCalled()
      expect(updateTicket).toHaveBeenCalledTimes(1)
      expect(updateTicket).toHaveBeenCalledWith(
        'TK-ghost-intakechase',
        expect.objectContaining({
          status: 'in_review',
          assignee_agent_id: 'human-owner',
          in_review_reason: 'missing_local_repo',
          notify_feishu: true,
        }),
      )
    })
  })

  describe('P1: Legitimate zero-diff remoteEvidence auto-close channel', () => {
    it('auto-closes zero-diff IndexNow HTTP 200 submission via remoteEvidence without zero_new_commits rejection', async () => {
      const agyRes = makePassedAgyResult({
        summary: 'Submitted 14 URLs to IndexNow (https://api.indexnow.org/indexnow) with HTTP 200 OK.',
        verified_facts: ['POST https://api.indexnow.org/indexnow returned HTTP 200 for 14 URLs'],
        completed_steps: ['Ran aisaaskit growth indexnow submit'],
        evidence_refs: ['indexnow:200:14_urls'],
      })
      const remoteEv = await verifyScopedZeroDiffRemoteEvidence({
        projectId: 'intakechase',
        env: 'production',
        ticketTitle: '[SEO] Submit sitemap URLs to IndexNow / Bing',
        ticketType: 'seo',
        agyRes,
      })
      expect(remoteEv).not.toBeNull()
      expect(remoteEv?.verified).toBe(true)
      expect(remoteEv?.kind).toBe('indexnow_submission')
      expect(remoteEv?.autoCloseEligible).toBe(true)
      expect(remoteEv?.deterministicProof?.httpStatus).toBe(200)

      const gate = evaluateScopedRepairEvidenceGate({
        agyRes,
        mode: 'scoped_repair',
        remoteEvidence: remoteEv,
        evidenceCheck: {
          isGitRepo: true,
          hasGitAdvance: false,
          isMockRunner: false,
          projectId: 'intakechase',
          requiresHostDeploy: true,
        },
      })
      expect(gate.verified).toBe(true)
      expect(gate.verifiedViaRemoteEvidence).toBe(true)

      const closeTicket = vi.fn(async () => ({ lease_released: true }))
      const updateTicket = vi.fn(async () => ({}))
      const client = { closeTicket, updateTicket } as unknown as DashboardHttpClient
      const res = await finalizeAgyTicketStatus({
        client,
        ticketId: 'TK-indexnow-ok',
        invocation: makeInvocation({ mode: 'scoped_repair' }),
        agyRes,
        triggeredA4: [],
        evidenceCheck: {
          isGitRepo: true,
          hasGitAdvance: false,
          isMockRunner: false,
          mode: 'scoped_repair',
          projectId: 'intakechase',
          requiresHostDeploy: true,
          remoteEvidence: remoteEv,
        },
        remoteEvidence: remoteEv,
      })
      expect(res.ticketStatus).toBe('done')
      expect(closeTicket).toHaveBeenCalledTimes(1)
      expect(closeTicket).toHaveBeenCalledWith(
        'TK-indexnow-ok',
        expect.objectContaining({
          reason: 'fixed',
          note: expect.stringContaining('[Remote Verified: indexnow_submission]'),
        }),
      )
    })

    it('verifies remote experiment launch via Console readback and rejects fabricated experiment IDs', async () => {
      const agyRes = makePassedAgyResult({
        summary: 'Launched 14-day checkout experiment exp-0683d8aecf2c on dtcshield.',
        verified_facts: ['Experiment exp-0683d8aecf2c created with status=running'],
        evidence_refs: ['experiment:exp-0683d8aecf2c'],
      })

      const verified = await verifyScopedZeroDiffRemoteEvidence({
        client: {
          listProjectExperiments: vi.fn(async () => [
            { experiment_id: 'exp-0683d8aecf2c', status: 'running', raw: {} },
          ]),
        },
        projectId: 'dtcshield',
        env: 'production',
        ticketTitle: 'Launch conversion experiment for DTCShield',
        agyRes,
      })
      expect(verified?.verified).toBe(true)
      expect(verified?.kind).toBe('experiment_launch')
      expect(verified?.autoCloseEligible).toBe(true)

      const fabricated = await verifyScopedZeroDiffRemoteEvidence({
        client: {
          listProjectExperiments: vi.fn(async () => [
            { experiment_id: 'exp-other-9999', status: 'running', raw: {} },
          ]),
        },
        projectId: 'dtcshield',
        env: 'production',
        ticketTitle: 'Launch conversion experiment for DTCShield',
        agyRes,
      })
      expect(fabricated?.verified).toBe(false)
      expect(fabricated?.autoCloseEligible).toBe(false)
    })

    it('auto-closes live release SHA re-verification when live SHA matches local HEAD, while still rejecting unverified zero-diff bug fixes', async () => {
      const reverifyRes = makePassedAgyResult({
        summary: 'Re-verified production live release: deployed_sha a23b3a8 matches origin/main HEAD HTTP 200.',
        verified_facts: ['live_sha=a23b3a8 matches local HEAD a23b3a8f1234'],
        evidence_refs: ['live_sha:a23b3a8'],
      })
      const reverifyEv = await verifyScopedZeroDiffRemoteEvidence({
        projectId: 'intakechase',
        env: 'production',
        ticketTitle: '[Reverify] Confirm production release is already deployed',
        agyRes: reverifyRes,
        localHeadCommit: 'a23b3a8f1234',
      })
      expect(reverifyEv?.verified).toBe(true)
      expect(reverifyEv?.kind).toBe('live_release_reverify')
      expect(reverifyEv?.autoCloseEligible).toBe(true)

      // Plain zero-diff bug fix with only self-reported claims MUST still fail closed
      const plainBugRes = makePassedAgyResult({
        summary: 'Fixed checkout button CSS alignment.',
        verified_facts: ['Button looks aligned'],
        evidence_refs: ['src/pages/checkout.tsx'],
      })
      const plainEv = await verifyScopedZeroDiffRemoteEvidence({
        projectId: 'dtcshield',
        env: 'production',
        ticketTitle: 'Fix checkout button alignment bug',
        ticketType: 'bug',
        agyRes: plainBugRes,
        localHeadCommit: 'deadbeef1234',
      })
      expect(plainEv).toBeNull()
      const plainGate = evaluateScopedRepairEvidenceGate({
        agyRes: plainBugRes,
        mode: 'scoped_repair',
        remoteEvidence: plainEv,
        evidenceCheck: {
          isGitRepo: true,
          hasGitAdvance: false,
          isMockRunner: false,
          projectId: 'dtcshield',
        },
      })
      expect(plainGate.verified).toBe(false)
      expect(plainGate.reason).toContain('zero new commits')
    })
  })

  describe('P1: Auto-Escalate real read + model override + post-retry cleanup', () => {
    it('persists escalation past cooldown expiry, overrides model_profile_id to gemini-4-neon-high on retry, logs hit, and clears flag after retry', async () => {
      const tmp = makeTempDir('aisaas-escalate-')
      const agentsYamlPath = join(tmp, 'agents.yaml')
      writeFileSync(
        agentsYamlPath,
        [
          'runner_id: runner-01',
          'model_profiles:',
          '  - model_profile_id: gemini-4-neon-medium',
          '    cli_args: ["--model", "gemini-4-neon-medium", "--effort", "medium", "--output-format", "json"]',
          '  - model_profile_id: gemini-4-neon-high',
          '    cli_args: ["--model", "gemini-4-neon-high", "--effort", "high", "--output-format", "json"]',
          'instances:',
          '  - agent_id: runner-agy-coder-neon-01',
          '    model_profile_id: gemini-4-neon-medium',
          '    roles: ["repairer", "builder", "inspector"]',
          '    quota_group_id: qg-neon',
          '    slots: 1',
          '    credential_ref: agy',
          '    runtime: agy',
          '  - agent_id: runner-agy-judge-neon-01',
          '    model_profile_id: gemini-4-neon-high',
          '    roles: ["repairer", "judge"]',
          '    quota_group_id: qg-neon',
          '    slots: 1',
          '    credential_ref: agy',
          '    runtime: agy',
        ].join('\n'),
        'utf8',
      )

      const stateDir = join(tmp, 'state')
      mkdirSync(stateDir, { recursive: true })
      const dbPath = join(stateDir, 'orchestrator.sqlite')
      const ticketId = 'TK-auto-escalate-01'

      // Seed attempt-1 auto_escalate cooldown that has ALREADY expired (60s passed)
      const prepStore = new OrchestratorStore(dbPath)
      prepStore.setTicketFailureCooldown(
        ticketId,
        Date.now() - 5_000,
        'auto_escalate:gemini-4-neon-medium->gemini-4-neon-high',
      )
      // Verify pruning expired cooldowns does NOT delete the pending model escalation
      prepStore.pruneExpiredTicketCooldowns()
      expect(prepStore.getTicketFailureCooldown(ticketId)).toBeNull()
      expect(prepStore.getTicketModelEscalation(ticketId)?.to_model_profile_id).toBe(
        'gemini-4-neon-high',
      )
      prepStore.close()

      const baseTicket = {
        ticket_id: ticketId,
        type: 'bug',
        project_id: '_platform',
        env: 'production',
        title: 'Retry ticket after first attempt failure',
        description: 'Should escalate to gemini-4-neon-high',
        status: 'ready',
        priority: 'P1',
        symptoms: [],
        thread_seq: 1,
        assignee_agent_id: null,
        action_item_id: null,
        created_at: '2026-12-31T00:00:00Z',
        updated_at: '2026-12-31T00:00:00Z',
      }

      const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const pathname = url.pathname
        const method = req.method ?? 'GET'
        const body = await readJsonBody(req)
        const send = (status: number, payload: unknown) => {
          res.statusCode = status
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Connection', 'close')
          res.end(JSON.stringify(payload))
        }
        if (method === 'GET' && pathname === '/v1/sdk-policy') {
          return send(200, { ok: true, policy: { cli: { min_required: '0.1.0' } } })
        }
        if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
          return send(200, { ok: true, updated_instances: 2, updated_quota_groups: 1 })
        }
        if (method === 'POST' && pathname === '/v1/control/runners/skills-heartbeat') {
          return send(200, { ok: true })
        }
        if (method === 'GET' && pathname === '/v1/control/action-center') {
          return send(200, { ok: true, items: [] })
        }
        if (method === 'GET' && pathname === '/v1/control/tickets') {
          return send(200, { ok: true, tickets: [baseTicket] })
        }
        if (method === 'GET' && pathname === '/v1/control/projects') {
          return send(200, { ok: true, projects: [] })
        }
        if (method === 'POST' && pathname === '/v1/control/cluster/dispatch') {
          return send(200, {
            ok: true,
            dispatch_id: 'disp-esc-1',
            status: 'dispatched',
            selected_agent: {
              agent_id: 'runner-agy-coder-neon-01',
              model_profile_id: 'gemini-4-neon-medium',
              runner_id: 'runner-01',
            },
          })
        }
        if (method === 'POST' && pathname.startsWith('/v1/control/cluster/dispatches/')) {
          return send(200, { ok: true })
        }
        if (method === 'POST' && pathname === `/v1/control/tickets/${ticketId}/claim`) {
          return send(200, {
            ticket: { ...baseTicket, status: 'in_progress' },
            lease: {
              lease_id: 'lease-esc-1',
              lock_key: `ticket:${ticketId}`,
              fencing_token: 2,
              holder_agent_id: String(body.agent_id ?? 'runner-agy-judge-neon-01'),
              holder_runner_id: 'runner-01',
              expires_at: new Date(Date.now() + 300_000).toISOString(),
            },
          })
        }
        if (method === 'GET' && pathname === `/v1/control/tickets/${ticketId}/context`) {
          return send(200, {
            ticket: { ...baseTicket, status: 'in_progress' },
            latest_handoff: null,
            threads: [{ body: '[Auto-Escalate] First attempt failed on gemini-4-neon-medium.' }],
            memories: [],
          })
        }
        if (method === 'POST' && pathname === '/v1/control/opportunities/kb/wiki/query') {
          return send(200, { ok: true, matched_pages: [] })
        }
        if (method === 'POST' && pathname === '/v1/control/runs') {
          return send(200, { ok: true, run_id: body.run_id ?? 'run-1', revision: body.revision ?? 1 })
        }
        if (method === 'POST' && pathname === `/v1/control/tickets/${ticketId}/handoffs`) {
          return send(201, {
            handoff: { handoff_id: 'ho-esc-1', ticket_id: ticketId, thread_seq: 2, ...body },
          })
        }
        if (method === 'POST' && pathname === `/v1/control/tickets/${ticketId}/close`) {
          return send(200, { ok: true, ticket: { ...baseTicket, status: 'done' }, lease_released: true })
        }
        if (method === 'POST' && pathname === '/v1/control/locks/release') {
          return send(200, { ok: true, released: true })
        }
        if (method === 'POST' && pathname === '/v1/control/loop-logs/batch') {
          const entries = (body.entries as Array<{ log_id?: string }>) ?? []
          return send(200, { accepted: entries.map((e) => e.log_id ?? 'log'), duplicates: [] })
        }
        return send(200, { ok: true })
      })

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind server')
      const baseUrl = `http://127.0.0.1:${addr.port}`

      const capturedInvocations: AgyDaemonInvocationAllowed[] = []
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const client = new DashboardHttpClient({ baseUrl, token: 'tok-test' })
        const tick = await runDaemonTick({
          client,
          runnerId: 'runner-01',
          env: 'production',
          autonomy: 'A2',
          executor: 'agy',
          agentsConfigPath: agentsYamlPath,
          stateDir,
          inMemoryStore: false,
          defaultResearchCwd: tmp,
          agyRunner: async (inv) => {
            capturedInvocations.push(inv)
            return makePassedAgyResult({
              model: inv.model,
              effort: inv.effort,
            })
          },
        })

        expect(tick.ok).toBe(true)
        expect(capturedInvocations).toHaveLength(1)
        const inv = capturedInvocations[0]!
        expect(inv.model_profile_id).toBe('gemini-4-neon-high')
        expect(inv.model).toBe('gemini-4-neon-high')
        expect(inv.effort).toBe('high')
        expect(inv.agent_id).toBe('runner-agy-judge-neon-01')
        const modelFlagIdx = inv.args.indexOf('--model')
        expect(inv.args[modelFlagIdx + 1]).toBe('gemini-4-neon-high')
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          expect.stringContaining('[Auto-Escalate:Hit]'),
        )

        // Verify audit log recorded and escalation flag cleared after round 2 finished
        const verifyStore = new OrchestratorStore(dbPath)
        const auditLogs = verifyStore.getAuditLogs(ticketId)
        expect(auditLogs.some((a) => a.reason_code === 'auto_escalate_applied')).toBe(true)
        expect(verifyStore.getTicketModelEscalation(ticketId)).toBeNull()
        verifyStore.close()
      } finally {
        consoleErrorSpy.mockRestore()
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        )
      }
    })
  })

  describe('P2: Handoff ordering, Wiki project_id passthrough, and Action-Center linked-ticket filtering', () => {
    it('prioritizes host_verify_failed over awaiting_host_deploy in resolveInReviewHumanHandoff', () => {
      const decision = resolveInReviewHumanHandoff({
        invocation: makeInvocation({ mode: 'scoped_repair' }),
        agyRes: makePassedAgyResult({ resolution: 'needs_review' }),
        triggeredA4: [],
        evidenceCheck: {
          isGitRepo: true,
          hasGitAdvance: true,
          isMockRunner: false,
          projectId: 'dtcshield',
          requiresHostDeploy: true,
          hostDeployInvoked: false,
          hostDeployOk: false,
          hostVerifyExitCode: 1,
          hostVerifyCommand: 'pnpm test',
        },
      })
      expect(decision.assigneeAgentId).toBe('human-owner')
      expect(decision.inReviewReason).toBe('host_verify_failed')
      expect(decision.notifyFeishu).toBe(true)

      // When host verify passed (exit 0) and deploy hasn't run, still awaiting_host_deploy
      const deployDecision = resolveInReviewHumanHandoff({
        invocation: makeInvocation({ mode: 'scoped_repair' }),
        agyRes: makePassedAgyResult({ resolution: 'needs_review' }),
        triggeredA4: [],
        evidenceCheck: {
          isGitRepo: true,
          hasGitAdvance: true,
          isMockRunner: false,
          projectId: 'dtcshield',
          requiresHostDeploy: true,
          hostDeployInvoked: false,
          hostDeployOk: false,
          hostVerifyExitCode: 0,
        },
      })
      expect(deployDecision.inReviewReason).toBe('awaiting_host_deploy')
    })

    it('passes project_id through hydrateWikiKnowledgeForWorkItem -> queryOpportunityWikiWithMeta -> Console API body', async () => {
      const receivedBodies: Array<Record<string, unknown>> = []
      const server: Server = createServer(async (req, res) => {
        receivedBodies.push(await readJsonBody(req))
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            ok: true,
            matched_pages: [{ slug: 'site/intakechase', title: 'IntakeChase' }],
          }),
        )
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind server')

      try {
        const client = new DashboardHttpClient({
          baseUrl: `http://127.0.0.1:${addr.port}`,
          token: 'tok-wiki',
        })
        const res = await hydrateWikiKnowledgeForWorkItem({
          client,
          ticketId: 'TK-wiki-proj',
          projectId: 'intakechase',
          title: 'Fix W-9 generator sitemap',
          bypassCache: true,
        })
        expect(res.pages).toHaveLength(1)
        expect(receivedBodies).toHaveLength(1)
        expect(receivedBodies[0]?.project_id).toBe('intakechase')
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        )
      }
    })

    it('skips unclosed action_items whose linked ticket is already in_review, blocked, or done', async () => {
      const makeActionItem = (
        itemId: string,
        ticketId: string,
        extra: Partial<ControlActionItem> = {},
      ): ControlActionItem => ({
        item_id: itemId,
        project_id: 'dtcshield',
        env: 'production',
        kind: 'finding',
        title: `Action for ${ticketId}`,
        summary: 'Test action item',
        severity: 'P2',
        autonomy_level: 'A2',
        status: 'open',
        dispatchable: true,
        ticket_id: ticketId,
        payload: {},
        ...extra,
      })

      const items: ControlActionItem[] = [
        makeActionItem('act-in-review', 'TK-093eb09997b8'),
        makeActionItem('act-blocked-inline', 'TK-blocked-1', { ticket_status: 'blocked' }),
        makeActionItem('act-done', 'TK-done-1'),
        makeActionItem('act-ready', 'TK-ready-1'),
      ]

      const ticketStatusMap: Record<string, string> = {
        'TK-093eb09997b8': 'in_review',
        'TK-done-1': 'done',
        'TK-ready-1': 'ready',
      }
      const getTicketContext = vi.fn(async (tid: string) => ({
        ticket: {
          ticket_id: tid,
          type: 'bug' as const,
          project_id: 'dtcshield',
          env: 'production' as const,
          title: tid,
          description: '',
          status: ticketStatusMap[tid] ?? 'ready',
          priority: 'P2' as const,
          symptoms: [],
          thread_seq: 0,
          assignee_agent_id: null,
          action_item_id: null,
          created_at: '2026-12-31T00:00:00Z',
          updated_at: '2026-12-31T00:00:00Z',
        },
        latest_handoff: null,
        threads: [],
        memories: [],
      }))

      const filtered = await filterPolledActionItemsByLinkedTicketStatus({
        items,
        dispatchableTickets: [],
        client: { getTicketContext },
      })

      expect(filtered.items.map((i) => i.item_id)).toEqual(['act-ready'])
      expect(filtered.skipped).toEqual([
        { item_id: 'act-in-review', ticket_id: 'TK-093eb09997b8', ticket_status: 'in_review' },
        { item_id: 'act-blocked-inline', ticket_id: 'TK-blocked-1', ticket_status: 'blocked' },
        { item_id: 'act-done', ticket_id: 'TK-done-1', ticket_status: 'done' },
      ])
      // Inline ticket_status='blocked' should skip without issuing an extra getTicketContext request
      expect(getTicketContext).not.toHaveBeenCalledWith('TK-blocked-1')

      // End-to-end check via runDaemonTick: TK-093eb09997b8 in_review action_item is never claimed or executed
      const claimedItemIds: string[] = []
      const server: Server = createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const pathname = url.pathname
        const method = req.method ?? 'GET'
        const send = (status: number, payload: unknown) => {
          res.statusCode = status
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Connection', 'close')
          res.end(JSON.stringify(payload))
        }
        if (method === 'GET' && pathname === '/v1/sdk-policy') {
          return send(200, { ok: true, policy: { cli: { min_required: '0.1.0' } } })
        }
        if (method === 'POST' && pathname === '/v1/control/agents/snapshot') {
          return send(200, { ok: true, updated_instances: 1, updated_quota_groups: 0 })
        }
        if (method === 'POST' && pathname === '/v1/control/runners/skills-heartbeat') {
          return send(200, { ok: true })
        }
        if (method === 'GET' && pathname === '/v1/control/action-center') {
          return send(200, {
            ok: true,
            items: [makeActionItem('act-spin-1', 'TK-093eb09997b8')],
          })
        }
        if (method === 'GET' && pathname === '/v1/control/tickets') {
          return send(200, { ok: true, tickets: [] })
        }
        if (method === 'GET' && pathname === '/v1/control/projects') {
          return send(200, { ok: true, projects: [] })
        }
        if (method === 'GET' && pathname === '/v1/control/tickets/TK-093eb09997b8/context') {
          return send(200, {
            ticket: {
              ticket_id: 'TK-093eb09997b8',
              type: 'bug',
              project_id: 'dtcshield',
              env: 'production',
              title: 'Waiting for human review',
              description: '',
              status: 'in_review',
              priority: 'P2',
              symptoms: [],
              thread_seq: 1,
              assignee_agent_id: 'human-owner',
              action_item_id: 'act-spin-1',
              created_at: '2026-12-31T00:00:00Z',
              updated_at: '2026-12-31T00:00:00Z',
            },
            latest_handoff: null,
            threads: [],
            memories: [],
          })
        }
        if (method === 'POST' && pathname.includes('/claim')) {
          claimedItemIds.push(pathname)
          return send(200, { ok: true, ticket_id: 'TK-093eb09997b8' })
        }
        return send(200, { ok: true })
      })

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind server')
      try {
        const client = new DashboardHttpClient({
          baseUrl: `http://127.0.0.1:${addr.port}`,
          token: 'tok-ac',
        })
        const agyRunner = vi.fn(async () => makePassedAgyResult())
        const tick = await runDaemonTick({
          client,
          runnerId: 'runner-01',
          env: 'production',
          autonomy: 'A2',
          executor: 'agy',
          inMemoryStore: true,
          agyRunner,
        })
        expect(tick.ok).toBe(true)
        expect(tick.status).toBe('idle')
        expect(tick.items_processed).toBe(0)
        expect(claimedItemIds).toEqual([])
        expect(agyRunner).not.toHaveBeenCalled()
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        )
      }
    })
  })
})
