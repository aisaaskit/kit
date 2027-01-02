import { describe, expect, it } from 'vitest'
import {
  buildAgyDaemonInvocation,
  buildWikiQueryForWorkItem,
  classifyRemoteApiOpsWorkItem,
} from '../src/cli-daemon.js'

describe('English coding-agent system prompt & bilingual ticket-title classification', () => {
  it('injects clean English system guardrails with zero hardcoded Chinese characters for both isolated worktrees and ephemeral PR clones', () => {
    const wtInv = buildAgyDaemonInvocation({
      autonomy: 'A2',
      executionMode: 'scoped_repair',
      workdir: '/var/tmp/wt-tk-demo',
      branch: 'patrol/tk-demo',
      ticketId: 'tk-demo',
      isolatedWorktree: {
        worktreePath: '/var/tmp/wt-tk-demo',
        worktreeBranch: 'patrol/tk-demo',
        baseRef: 'origin/main',
        defaultBranch: 'main',
        mainRepoPath: '/repos/demo',
      },
      item: {
        item_id: 'tk-demo',
        project_id: 'demo-app',
        env: 'sandbox',
        severity: 'P1',
        kind: 'bug',
        title: 'Fix broken canonical tag on pricing page',
      },
    })
    expect(wtInv.allowed).toBe(true)
    if (!wtInv.allowed) return
    expect(wtInv.prompt).toContain('ISOLATED GIT WORKTREE: You are operating inside an isolated git worktree')
    expect(wtInv.prompt).toContain('NEVER modify the main repository directory')
    expect(wtInv.prompt).toContain('HOST 2PC RELEASE GUARDRAIL (CRITICAL): NEVER run production deployments inside a subagent')
    expect(/[\u4e00-\u9fff]/.test(wtInv.prompt)).toBe(false)

    const prInv = buildAgyDaemonInvocation({
      autonomy: 'A2',
      executionMode: 'scoped_repair',
      workdir: '/var/tmp/clone-tk-pr',
      branch: 'aisaas/tk-pr',
      ticketId: 'tk-pr',
      isolatedWorktree: {
        worktreePath: '/var/tmp/clone-tk-pr',
        worktreeBranch: 'aisaas/tk-pr',
        baseRef: 'origin/main',
        defaultBranch: 'main',
        mainRepoPath: '/var/tmp/clone-tk-pr',
        ephemeralClone: true,
        deliveryMode: 'pull_request',
        githubRepo: 'acme/demo-app',
      },
      item: {
        item_id: 'tk-pr',
        project_id: 'demo-app',
        env: 'sandbox',
        severity: 'P1',
        kind: 'bug',
        title: 'Fix SSR metadata',
      },
    })
    expect(prInv.allowed).toBe(true)
    if (!prInv.allowed) return
    expect(prInv.prompt).toContain('EPHEMERAL TENANT REPO CLONE: You are operating inside a temporary repository')
    expect(/[\u4e00-\u9fff]/.test(prInv.prompt)).toBe(false)
  })

  it('matches both English and Chinese ticket-title prefixes for classification and Wiki query noise stripping', () => {
    expect(
      classifyRemoteApiOpsWorkItem({ title: '[Weekly Knowledge Governance] 2027-W01 Wiki Lint' }),
    ).toMatchObject({ isRemoteApiOps: true, kind: 'wiki_curate' })
    expect(
      classifyRemoteApiOpsWorkItem({ title: '[周度知识库治理] 2027-W01 Wiki Lint' }),
    ).toMatchObject({ isRemoteApiOps: true, kind: 'wiki_curate' })

    expect(
      classifyRemoteApiOpsWorkItem({ title: '[Opportunity Pre-Research] WCAG Audit SaaS' }),
    ).toMatchObject({ isResearch: true, kind: 'research_analysis' })
    expect(
      classifyRemoteApiOpsWorkItem({ title: '[机会预研] WCAG Audit SaaS' }),
    ).toMatchObject({ isResearch: true, kind: 'research_analysis' })

    const qEn = buildWikiQueryForWorkItem('shop-app', '[Opportunity Pre-Research 04] Shopify tax audit')
    expect(qEn.toLowerCase()).not.toContain('opportunity pre-research')
    expect(qEn.toLowerCase()).toContain('shopify')

    const qZh = buildWikiQueryForWorkItem('shop-app', '[机会预研 04] Shopify tax audit')
    expect(qZh).not.toContain('机会预研')
    expect(qZh.toLowerCase()).toContain('shopify')
  })
})
