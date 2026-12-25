import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyLiveAgentLeases,
  evaluateScopedRepairEvidenceGate,
  isPlatformCliWorkItem,
  resolveConcurrencyScopeKey,
  resolveEscalatedModelProfile,
  resolveProjectLocalDir,
} from '../src/cli-daemon.js'

describe('Patrol Daemon 6-point hardening (routing, live leases, independent verifier, escalation)', () => {
  it('routes misfiled project_id="aisaaskit" CLI/SDK/Skill items to _platform (/repos/aisaas) and sub-module scope', () => {
    const root = mkdtempSync(join(tmpdir(), 'patrol-routing-'))
    try {
      const aisaasDir = join(root, 'aisaas')
      const siteDir = join(root, 'aisaaskit-site')
      mkdirSync(aisaasDir, { recursive: true })
      mkdirSync(siteDir, { recursive: true })
      const appsJson = join(root, 'apps.json')
      writeFileSync(
        appsJson,
        JSON.stringify({ apps: { aisaaskit: { app_id: 'aisaaskit', local_dir: siteDir } } }),
      )

      const cliWorkItem = {
        project_id: 'aisaaskit',
        type: 'feature',
        title: '新增 discover keywords 批量查词命令，直连 Vault OpenSEO',
      }
      expect(isPlatformCliWorkItem(cliWorkItem)).toBe(true)
      expect(
        resolveProjectLocalDir('aisaaskit', {
          appsConfigPath: appsJson,
          reposRootDir: root,
          workItemMeta: cliWorkItem,
        }),
      ).toBe(aisaasDir)
      expect(resolveConcurrencyScopeKey(cliWorkItem)).toBe('_platform:cli')

      // Marketing docs site tickets stay on aisaaskit-site
      const siteWorkItem = {
        project_id: 'aisaaskit',
        type: 'seo',
        title: 'Fix hero CTA copy on aisaaskit.app landing page',
      }
      expect(isPlatformCliWorkItem(siteWorkItem)).toBe(false)
      expect(
        resolveProjectLocalDir('aisaaskit', {
          appsConfigPath: appsJson,
          reposRootDir: root,
          workItemMeta: siteWorkItem,
        }),
      ).toBe(siteDir)
      expect(resolveConcurrencyScopeKey(siteWorkItem)).toBe('aisaaskit')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('overlays real-time inFlightByAgent counts onto heartbeat snapshot active_leases & quota_groups', () => {
    const baseSnapshot = {
      runner_id: 'runner-01',
      quota_groups: [{ quota_group_id: 'agy_cloud-runner_account', max_parallel: 3, active_count: 0 }],
      instances: [
        {
          agent_id: 'cloud-runner-agy-coder-neon-01',
          runner_id: 'runner-01',
          runtime: 'workspace-cli' as const,
          model_profile_id: 'gemini-4-neon-medium',
          model_family: 'gemini-neon',
          roles: ['builder', 'repairer'],
          quota_group_id: 'agy_cloud-runner_account',
          slots: 2,
          active_leases: 0,
          status: 'online' as const,
        },
        {
          agent_id: 'cloud-runner-agy-coder-helium-01',
          runner_id: 'runner-01',
          runtime: 'workspace-cli' as const,
          model_profile_id: 'gemini-helium-high',
          model_family: 'gemini-helium',
          roles: ['builder', 'repairer'],
          quota_group_id: 'agy_cloud-runner_account',
          slots: 2,
          active_leases: 0,
          status: 'online' as const,
        },
      ],
    }

    const updated = applyLiveAgentLeases(
      baseSnapshot,
      new Map([['cloud-runner-agy-coder-neon-01', 2]]),
    )
    expect(updated.instances?.[0]?.active_leases).toBe(2)
    expect(updated.instances?.[1]?.active_leases).toBe(0)
    expect(updated.quota_groups?.[0]?.active_count).toBe(2)
  })

  it('blocks auto-close via Independent Verifier when real git scoped_repair reports fixed with zero git advance and zero evidence', () => {
    const emptyRes = {
      ok: true,
      exit_code: 0,
      model: 'gemini-4-neon-medium',
      effort: 'medium',
      mode: 'scoped_repair' as const,
      verdict: 'passed' as const,
      resolution: 'fixed' as const,
      summary: 'Claimed fixed without touching git',
      verified_facts: [],
      completed_steps: [],
      dead_ends: [],
      next_actions: [],
      open_blockers: [],
      evidence_refs: [],
      duration_ms: 1000,
      tokens_in: 100,
      tokens_out: 50,
      cost_usd: 0.01,
      command: 'agy -p ...',
    }

    const blocked = evaluateScopedRepairEvidenceGate({
      agyRes: emptyRes,
      evidenceCheck: { isGitRepo: true, hasGitAdvance: false, isMockRunner: false },
    })
    expect(blocked.verified).toBe(false)
    expect(blocked.reason).toContain('Independent Verifier')

    const blockedWithoutHostVerify = evaluateScopedRepairEvidenceGate({
      agyRes: emptyRes,
      evidenceCheck: { isGitRepo: true, hasGitAdvance: true, isMockRunner: false, headCommit: 'abc1234' },
    })
    expect(blockedWithoutHostVerify.verified).toBe(false)

    const passedWithCommitAndHostVerify = evaluateScopedRepairEvidenceGate({
      agyRes: emptyRes,
      evidenceCheck: {
        isGitRepo: true,
        hasGitAdvance: true,
        isMockRunner: false,
        headCommit: 'abc1234',
        hostVerifyExitCode: 0,
        hostVerifyCommand: 'pnpm test',
      },
    })
    expect(passedWithCommitAndHostVerify.verified).toBe(true)

    const blockedSelfReportedEvidenceOnly = evaluateScopedRepairEvidenceGate({
      agyRes: { ...emptyRes, evidence_refs: ['commit:abc1234'] },
      evidenceCheck: { isGitRepo: true, hasGitAdvance: false, isMockRunner: false, hostVerifyExitCode: 0 },
    })
    expect(blockedSelfReportedEvidenceOnly.verified).toBe(false)
  })

  it('resolves model escalation from medium/helium to gemini-4-neon-high', () => {
    expect(resolveEscalatedModelProfile('gemini-4-neon-medium')).toBe('gemini-4-neon-high')
    expect(resolveEscalatedModelProfile('gemini-helium-high')).toBe('gemini-4-neon-high')
    expect(resolveEscalatedModelProfile('gemini-4-neon-high')).toBeNull()
  })
})
