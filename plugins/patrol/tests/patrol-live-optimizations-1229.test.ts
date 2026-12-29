import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveAllowedScopedRepairTestPaths } from '../src/arbitration.js'
import {
  DEFAULT_WIKI_QUERY_TIMEOUT_MS,
  classifyAgyExecutionOutcome,
  getCrossRunnerSkipReason,
  summarizeSkillSyncFailure,
  runDaemonTick,
} from '../src/cli-daemon.js'
import { OrchestratorStore } from '../src/store.js'
import { StateMachineEngine } from '../src/state-machine.js'
import type { DashboardHttpClient } from '../src/dashboard-http-client.js'

describe('Patrol live ops optimizations (12-29)', () => {
  it('allows updating generic site integration tests & domain-paired tests while still blocking security/golden/deleted tests', () => {
    const allowedSite = resolveAllowedScopedRepairTestPaths({
      ticketType: 'growth',
      modifiedFiles: [
        { path: 'web/src/pages/HomePage.tsx', status: 'M' },
        { path: 'tests/site.test.ts', status: 'M' },
        { path: 'tests/auth-security.test.ts', status: 'M' },
      ],
    })
    expect(allowedSite.has('tests/site.test.ts')).toBe(true)
    expect(allowedSite.has('tests/auth-security.test.ts')).toBe(false)

    const allowedDomain = resolveAllowedScopedRepairTestPaths({
      ticketType: 'bug',
      modifiedFiles: [
        { path: 'src/services/wiki-eval.ts', status: 'M' },
        { path: 'tests/wiki-telemetry-hybrid-and-nocooldown.test.ts', status: 'M' },
        { path: 'tests/wiki-golden-regression.test.ts', status: 'M' },
        { path: 'tests/site.test.ts', status: 'D' },
      ],
    })
    expect(allowedDomain.has('tests/wiki-telemetry-hybrid-and-nocooldown.test.ts')).toBe(true)
    expect(allowedDomain.has('tests/wiki-golden-regression.test.ts')).toBe(false)
    expect(allowedDomain.has('tests/site.test.ts')).toBe(false)
  })

  it('short-circuits active_experiment_observation_window & observation_window_locked & stale_data_freshness in getCrossRunnerSkipReason', () => {
    expect(
      getCrossRunnerSkipReason(
        { ok: true, dispatched: false, reason: 'active_experiment_observation_window:exp-123' } as never,
        'netcup-01',
      ),
    ).toBe('active_experiment_observation_window:exp-123')

    expect(
      getCrossRunnerSkipReason(
        { ok: true, dispatched: false, reason: 'observation_window_locked:canary_mutex:aisaaskit:production' } as never,
        'netcup-01',
      ),
    ).toBe('observation_window_locked:canary_mutex:aisaaskit:production')

    expect(
      getCrossRunnerSkipReason(
        { ok: true, dispatched: false, reason: 'stale_data_freshness:gsc' } as never,
        'netcup-01',
      ),
    ).toBe('stale_data_freshness:gsc')
  })

  it('classifies protection zone & observation window blocks with explicit failureCode instead of agy_exit_0', () => {
    const res1 = classifyAgyExecutionOutcome(
      {
        ok: false,
        exit_code: 0,
        verdict: 'failed',
        summary: 'Blocked by protection zone',
        error: 'POST_COMMIT_READ_ONLY_PROTECTION_ZONE_VIOLATION: modified protected paths [tests/site.test.ts]',
        model: 'gemini-4-neon-medium',
        effort: 'medium',
        mode: 'scoped_repair',
        command: 'agy',
        duration_ms: 1000,
        tokens_in: 100,
        tokens_out: 50,
        cost_usd: 0.01,
        evidence_refs: [],
        next_actions: [],
        dead_ends: [],
      },
      'agy',
    )
    expect(res1.failureCode).toBe('POST_COMMIT_READ_ONLY_PROTECTION_ZONE_VIOLATION')
    expect(res1.failureCategory).toBe('permission_or_budget_blocked')

    const res2 = classifyAgyExecutionOutcome(
      {
        ok: false,
        exit_code: 0,
        verdict: 'failed',
        summary: 'Blocked by aisaaskit-seo-geo Observation-Window Guard',
        error: 'Blocked by active 14-day experiment Observation-Window Guard',
        model: 'gemini-4-neon-low',
        effort: 'low',
        mode: 'scoped_repair',
        command: 'agy',
        duration_ms: 1000,
        tokens_in: 100,
        tokens_out: 50,
        cost_usd: 0.01,
        evidence_refs: [],
        next_actions: [],
        dead_ends: [],
      },
      'agy',
    )
    expect(res2.failureCode).toBe('OBSERVATION_WINDOW_GUARD')
    expect(res2.failureCategory).toBe('permission_or_budget_blocked')
  })

  it('compacts huge SKILL_SETUP_CONFLICT JSON into a concise single-line summary and uses 5s wiki_rag default timeout', () => {
    expect(DEFAULT_WIKI_QUERY_TIMEOUT_MS).toBe(5000)
    const hugeJson = JSON.stringify({
      ok: false,
      data: {
        conflicting_skills: [
          'aisaaskit-dev',
          'aisaaskit-seo-geo',
          'aisaaskit-loop-qa',
          'aisaaskit-loop-growth',
          'aisaaskit-research',
          'aisaaskit-ui-craft',
          'aisaaskit-site-discovery',
        ],
        conflicts: Array.from({ length: 220 }, (_, i) => ({ file: `file-${i}.md`, diff: 'x'.repeat(2000) })),
      },
      error: {
        code: 'SKILL_SETUP_CONFLICT',
        reason: 'Detected 220 local skill customization conflict(s) across 7 skill(s). No files were overwritten.',
      },
    })
    const summary = summarizeSkillSyncFailure('', hugeJson)
    expect(summary.length).toBeLessThan(350)
    expect(summary).toContain('SKILL_SETUP_CONFLICT')
    expect(summary).toContain('skills=[aisaaskit-dev')
    expect(summary).toContain('+1]')
  })

  it('does not throw UNIQUE constraint failed: pipeline_runs.run_id on re-claimed action item and cools down blocked tickets', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'patrol-1229-opt-'))
    try {
      const stateDir = join(tmpDir, 'state')
      mkdirSync(stateDir, { recursive: true })
      const store = new OrchestratorStore(join(stateDir, 'orchestrator.db'))
      const sm = new StateMachineEngine(store)

      // Pre-seed an existing run with the exact deterministic run_id for act-repeat-1:netcup-test
      const { createHash } = await import('node:crypto')
      const baseRunId = `run-${createHash('sha256').update('claim:act-repeat-1:netcup-test').digest('hex').slice(0, 10)}`
      sm.createRun({
        run_id: baseRunId,
        workflow_id: 'wf-app-walkthrough-triage',
        loop_id: 'L1_saas_qa_repair',
        project_id: 'aisaaskit',
        env: 'production',
        ticket_id: 'TK-repeat-1',
        commit_sha: 'abc1234',
        budget_usd: 5,
        metadata: {},
        actor_id: 'daemon:netcup-test',
      })
      store.close()

      let dispatchCalls = 0
      const fakeClient = {
        listProjects: async () => [],
        listDispatchableActionItems: async () => [
          {
            item_id: 'act-repeat-1',
            project_id: 'aisaaskit',
            env: 'production',
            kind: 'seo',
            severity: 'P2',
            title: 'SEO guard test',
            summary: 'Test observation window short-circuit',
            ticket_id: 'TK-repeat-1',
            autonomy_level: 'A2',
            payload: {},
          },
        ],
        listDispatchableTickets: async () => [],
        claimActionItem: async () => ({
          ok: true,
          ticket_id: 'TK-repeat-1',
          item: {
            item_id: 'act-repeat-1',
            project_id: 'aisaaskit',
            env: 'production',
            kind: 'seo',
            severity: 'P2',
            title: 'SEO guard test',
            summary: 'Test observation window short-circuit',
            ticket_id: 'TK-repeat-1',
            autonomy_level: 'A2',
            payload: {},
          },
        }),
        dispatchClusterTicket: async () => {
          dispatchCalls += 1
          return {
            ok: true,
            dispatched: false,
            reason: 'active_experiment_observation_window:exp-4c6cffff8114',
          }
        },
        pushAgentsSnapshot: async () => ({ ok: true }),
        upsertRun: async () => ({ ok: true }),
        pushLoopLogsBatch: async () => ({ ok: true }),
      } as unknown as DashboardHttpClient

      const tick1 = await runDaemonTick({
        client: fakeClient,
        runnerId: 'netcup-test',
        env: 'production',
        autonomy: 'A2',
        executor: 'agy',
        stateDir,
        inMemoryStore: false,
        skipCliPolicyCheck: true,
      })

      expect(tick1.results).toHaveLength(1)
      expect(['blocked', 'skipped_lock_conflict']).toContain(tick1.results[0].status)
      expect(tick1.results[0].error ?? '').toContain('active_experiment_observation_window')
      expect(tick1.results[0].error ?? '').not.toContain('UNIQUE constraint failed')
      expect(dispatchCalls).toBe(1)

      // Second tick immediately after must skip TK-repeat-1 via persisted blocked cooldown (0 extra dispatch calls)
      const tick2 = await runDaemonTick({
        client: fakeClient,
        runnerId: 'netcup-test',
        env: 'production',
        autonomy: 'A2',
        executor: 'agy',
        stateDir,
        inMemoryStore: false,
        skipCliPolicyCheck: true,
      })
      expect(tick2.results).toHaveLength(0)
      expect(dispatchCalls).toBe(1)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
