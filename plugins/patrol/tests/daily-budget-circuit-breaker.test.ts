import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { OrchestratorStore } from '../src/store.js'
import { runDaemonTick } from '../src/cli-daemon.js'
import type { DashboardHttpClient } from '../src/dashboard-http-client.js'

function createMockClient(items: Array<{ item_id: string; project_id: string; env: 'sandbox' }>) {
  const claimActionItem = vi.fn(async (itemId: string) => ({
    ok: true as const,
    ticket_id: `tkt-${itemId}`,
    item: items.find((i) => i.item_id === itemId),
  }))

  const client = {
    baseUrl: 'http://mock-dashboard.local',
    hasToken: () => true,
    pushAgentsSnapshot: vi.fn(async (snap: any) => ({
      updated_instances: snap.instances?.length ?? 0,
      updated_quota_groups: snap.quota_groups?.length ?? 0,
    })),
    reportRunnerSkillsHeartbeat: vi.fn(async () => ({ ok: true })),
    listDispatchableActionItems: vi.fn(async () =>
      items.map((i) => ({
        ...i,
        kind: 'finding',
        title: `Test alert for ${i.project_id}`,
        severity: 'P2',
        autonomy_level: 'A2',
        status: 'open',
        dispatchable: true,
        payload: { workflow_id: 'wf-app-walkthrough-triage', action_kind: 'diagnose' },
      })),
    ),
    claimActionItem,
  } as unknown as DashboardHttpClient

  return { client, claimActionItem }
}

describe('Patrol daemon daily AI budget hard-cap circuit breaker', () => {
  it('trips per-project and global daily caps before claiming remote tickets', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'patrol-budget-cap-'))
    try {
      const todayIso = new Date().toISOString()
      const dbPath = join(stateDir, 'orchestrator.sqlite')
      const seedStore = new OrchestratorStore(dbPath)
      seedStore.db
        .prepare(
          `INSERT INTO loop_logs (
             log_id, loop_id, workflow_id, project_id, env, ticket_id, run_id, attempt_id,
             step_id, phase, outcome, synced, payload_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          'log-cap-1',
          'L1_saas_qa_repair',
          'wf-app-walkthrough-triage',
          'heavy-app',
          'sandbox',
          'tkt-prev',
          'run-prev',
          'att-prev',
          'execute',
          'execute',
          'succeeded',
          JSON.stringify({ cost_usd: 3.5 }),
          todayIso,
        )
      seedStore.close()

      const { client, claimActionItem } = createMockClient([
        { item_id: 'act-1', project_id: 'heavy-app', env: 'sandbox' },
      ])

      const summary = await runDaemonTick({
        client,
        runnerId: 'runner-test',
        smokeUrl: 'https://example.com',
        autonomy: 'A2',
        env: 'sandbox',
        projectId: 'heavy-app',
        stateDir,
        maxItems: 2,
        dailyBudgetUsd: 10,
        projectDailyBudgetUsd: 3.0,
        sessionIngest: { disabled: true },
      })

      expect(summary.ok).toBe(true)
      expect(summary.status).toBe('blocked')
      expect(summary.results).toHaveLength(1)
      expect(summary.results[0]?.status).toBe('skipped_budget')
      expect(summary.results[0]?.executed).toBe(false)
      expect(summary.results[0]?.error).toContain('Daily project budget circuit breaker tripped')
      expect(summary.budget_guard?.tripped_items).toBe(1)
      expect(summary.budget_guard?.today_total_spent_usd).toBe(3.5)
      // Must fail closed BEFORE claiming remote action items
      expect(claimActionItem).not.toHaveBeenCalled()

      // Now test global cap tripping for a brand-new project with $0 local spend
      const { client: client2, claimActionItem: claim2 } = createMockClient([
        { item_id: 'act-2', project_id: 'fresh-app', env: 'sandbox' },
      ])
      const summary2 = await runDaemonTick({
        client: client2,
        runnerId: 'runner-test',
        smokeUrl: 'https://example.com',
        autonomy: 'A2',
        env: 'sandbox',
        projectId: 'fresh-app',
        stateDir,
        maxItems: 1,
        dailyBudgetUsd: 3.0,
        projectDailyBudgetUsd: 5.0,
        sessionIngest: { disabled: true },
      })
      expect(summary2.status).toBe('blocked')
      expect(summary2.results[0]?.status).toBe('skipped_budget')
      expect(summary2.results[0]?.error).toContain('Daily patrol budget circuit breaker tripped')
      expect(claim2).not.toHaveBeenCalled()
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
