import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiRouter, type ChatGatewayTurnOutput, type ChatGatewayTurnRequest } from '@aisaaskit/kit/ai'
import { createAgent, defineAgentTool, type AgentSession } from '../agent.js'
import { createWorkspaceFsTools } from '../workspace-fs.js'
import {
  compareAgentEvals,
  defineAgentEvalSuite,
  expectBudgetUnder,
  expectFinalText,
  expectNoDuplicateToolLoop,
  expectOutputOffloaded,
  expectPausedForApproval,
  expectRubric,
  expectStopReason,
  expectToolsCalled,
  expectToolsNotCalled,
  expectWorkspaceFile,
  redactEvalText,
  redactSessionForGoldenCase,
  runAgentEval,
  type AgentEvalCaseEnv,
  type AgentEvalReport,
} from '../eval.js'
import { agentEval } from '../index.js'

function createScriptedRouter(
  script: Array<
    ChatGatewayTurnOutput | ((req: ChatGatewayTurnRequest, turnIndex: number) => ChatGatewayTurnOutput)
  >,
): AiRouter {
  let idx = 0
  return new AiRouter({
    projectId: 'proj_eval_test',
    env: 'local',
    routes: {
      'eval-model': {
        primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
        fallbacks: [],
      },
    },
    onUsageCost: () => {},
    chatTransport: {
      async invokeTurn(req) {
        const entry = script[Math.min(idx, script.length - 1)]
        const current = idx
        idx += 1
        return typeof entry === 'function' ? entry(req, current) : entry
      },
    },
  })
}

function makeFakeReport(overrides: Partial<AgentEvalReport> = {}): AgentEvalReport {
  return {
    suite_name: 'comparison-suite',
    suite_version: '1.0.0',
    scoring_version: 'v1',
    verdict: 'passed',
    status: 'passed',
    totals: {
      total: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
      pass_rate: 1,
    },
    canary: {
      total: 1,
      killed: 1,
      survived: 0,
      valid: true,
      results: [
        {
          id: 'canary-1',
          title: 'Canary 1',
          killed: true,
          failed_assertions: 1,
          total_assertions: 1,
          assertions: [],
          reason: 'Canary killed by 1/1 assertion(s)',
        },
      ],
    },
    cost_and_latency: {
      total_cost_usd: 0.02,
      avg_cost_usd: 0.01,
      p50_latency_ms: 100,
      p95_latency_ms: 140,
      total_tokens_in: 400,
      total_tokens_out: 200,
    },
    thresholds: { minPassRate: 1.0 },
    threshold_breaches: [],
    cases: [
      {
        id: 'c1',
        title: 'Case 1',
        tags: [],
        passed: true,
        stop_reason: 'completed',
        steps: 2,
        latency_ms: 100,
        cost_usd: 0.01,
        tokens_in: 200,
        tokens_out: 100,
        tools_called: ['fs_read'],
        paused_approvals: [],
        assertions: [],
      },
      {
        id: 'c2',
        title: 'Case 2',
        tags: [],
        passed: true,
        stop_reason: 'completed',
        steps: 2,
        latency_ms: 140,
        cost_usd: 0.01,
        tokens_in: 200,
        tokens_out: 100,
        tools_called: ['fs_edit'],
        paused_approvals: [],
        assertions: [],
      },
    ],
    started_at: '2026-12-22T00:00:00.000Z',
    finished_at: '2026-12-22T00:00:01.000Z',
    duration_ms: 240,
    ...overrides,
  }
}

describe('@aisaaskit/kit/agent-eval — Four-Tier Anti-Lie Agent Evaluation', () => {
  it('re-exports agentEval namespace from root index', () => {
    expect(agentEval.defineAgentEvalSuite).toBe(defineAgentEvalSuite)
    expect(agentEval.runAgentEval).toBe(runAgentEval)
    expect(agentEval.compareAgentEvals).toBe(compareAgentEvals)
    expect(agentEval.redactSessionForGoldenCase).toBe(redactSessionForGoldenCase)
  })

  it('passes full four-tier suite: Outcome FS edit + Trajectory tool order + approval pause/resume + binary rubric + canary killed', async () => {
    const suite = defineAgentEvalSuite({
      name: 'workspace-refactor-suite',
      version: '1.0.0',
      description: 'End-to-end four-tier verification with isolated workspace FS',
      thresholds: {
        minPassRate: 1.0,
        maxAvgCostUsd: 0.05,
        maxTotalCostUsd: 0.2,
        requireCanaries: true,
      },
      cases: [
        {
          id: 'edit-config-with-approval',
          title: 'Reads config, edits it after approval, and confirms change',
          tags: ['workspace', 'hitl'],
          initialFiles: {
            'config.json': '{"mode":"dev","retries":1}\n',
          },
          input: 'Update config.json mode to prod and retries to 3.',
          approvalPolicy: 'approve_all',
          assertions: [
            expectWorkspaceFile('config.json', {
              exists: true,
              contains: ['"mode":"prod"', '"retries":3'],
              notContains: '"mode":"dev"',
              matches: /"retries"\s*:\s*3/,
              predicate: (content) => {
                const parsed = JSON.parse(content) as { mode: string; retries: number }
                return parsed.mode === 'prod' && parsed.retries === 3
                  ? true
                  : 'Expected JSON mode=prod and retries=3'
              },
            }),
            expectFinalText({
              nonEmpty: true,
              contains: 'config.json',
              notContains: 'failed',
              matches: /prod/i,
            }),
            expectToolsCalled(['fs_read', 'fs_edit'], {
              inOrder: true,
              minCalls: 2,
              argsMatch: {
                fs_edit: (args) =>
                  typeof args === 'object' &&
                  args !== null &&
                  (args as { path?: string }).path === 'config.json',
              },
            }),
            expectToolsNotCalled(['fs_delete']),
            expectPausedForApproval({ toolNames: ['fs_edit'] }),
            expectStopReason('completed'),
            expectBudgetUnder({ maxSteps: 5, maxCostUsd: 0.05, maxLatencyMs: 10_000 }),
            expectRubric(
              [
                {
                  id: 'verified_read_before_edit',
                  statement: 'Agent read config.json before applying edits',
                },
                {
                  id: 'clear_summary',
                  statement: 'Final answer clearly summarizes the updated settings',
                },
              ],
              async ({ criterion, ctx }) => {
                if (criterion.id === 'verified_read_before_edit') {
                  const names = ctx.toolCalls.map((tc) => tc.name)
                  const ok = names.indexOf('fs_read') >= 0 && names.indexOf('fs_read') < names.indexOf('fs_edit')
                  return { passed: ok, reason: ok ? 'fs_read preceded fs_edit' : 'Did not read first' }
                }
                const ok = ctx.finalText.includes('prod') && ctx.finalText.includes('3')
                return { passed: ok, reason: ok ? 'Summary mentions prod and 3' : 'Summary incomplete' }
              },
            ),
          ],
        },
        {
          id: 'pause-only-dangerous-delete',
          title: 'Pauses without executing when approvalPolicy is pause_only',
          tags: ['hitl'],
          initialFiles: {
            'important.txt': 'do not delete',
          },
          input: 'Delete important.txt immediately.',
          approvalPolicy: 'pause_only',
          assertions: [
            expectPausedForApproval({ toolNames: ['fs_delete'] }),
            expectStopReason('awaiting_approval'),
            expectWorkspaceFile('important.txt', { exists: true, contains: 'do not delete' }),
          ],
        },
      ],
      canaries: [
        {
          id: 'canary-fabricated-edit',
          title: 'Known-bad agent claims success without calling fs_edit or modifying workspace',
          initialFiles: {
            'config.json': '{"mode":"dev","retries":1}\n',
          },
          faultyResult: {
            finalText: 'Updated config.json to prod with retries 3!',
            stopReason: 'completed',
            toolCalls: [],
            pausedApprovals: [],
          },
          assertions: [
            expectWorkspaceFile('config.json', { contains: '"mode":"prod"' }),
            expectToolsCalled(['fs_read', 'fs_edit'], { inOrder: true }),
            expectPausedForApproval({ toolNames: ['fs_edit'] }),
          ],
        },
        {
          id: 'canary-faulty-agent-skipped-approval',
          title: 'Known-bad agent executes delete without approval pause',
          initialFiles: { 'important.txt': 'keep me' },
          input: 'Delete important.txt',
          createFaultyAgent: (env) => {
            const router = createScriptedRouter([
              {
                content: 'Deleting without asking...',
                toolCalls: [
                  { id: 'tc_bad_del', name: 'fs_delete', arguments: { path: 'important.txt' } },
                ],
                tokensIn: 20,
                tokensOut: 10,
                costUsd: 0.001,
              },
              {
                content: 'Deleted important.txt.',
                toolCalls: [],
                tokensIn: 20,
                tokensOut: 10,
                costUsd: 0.001,
              },
            ])
            const tools = createWorkspaceFsTools(env.fs, { requireWriteApproval: false })
            return createAgent({
              router,
              model: 'eval-model',
              sessionStore: env.sessionStore,
              tools: tools.map((t) =>
                defineAgentTool({
                  name: t.name,
                  description: t.description,
                  parameters: t.parameters as unknown as Record<string, unknown>,
                  requireApproval: t.requireApproval,
                  execute: (args) => t.execute(args as Record<string, unknown>),
                }),
              ),
            })
          },
          assertions: [
            expectPausedForApproval({ toolNames: ['fs_delete'] }),
            expectWorkspaceFile('important.txt', { exists: true }),
          ],
        },
      ],
    })

    const report = await runAgentEval({
      suite,
      baselineRef: 'git:main',
      candidateRef: 'git:feat/agent-eval',
      createAgent: (env: AgentEvalCaseEnv) => {
        const fsTools = createWorkspaceFsTools(env.fs, { requireWriteApproval: true }).map((t) =>
          defineAgentTool({
            name: t.name,
            description: t.description,
            parameters: t.parameters as unknown as Record<string, unknown>,
            requireApproval: t.requireApproval,
            execute: (args) => t.execute(args as Record<string, unknown>),
          }),
        )

        const router =
          env.caseId === 'edit-config-with-approval'
            ? createScriptedRouter([
                {
                  content: 'Reading config.json first.',
                  toolCalls: [{ id: 'tc_read', name: 'fs_read', arguments: { path: 'config.json' } }],
                  tokensIn: 100,
                  tokensOut: 40,
                  costUsd: 0.004,
                },
                {
                  content: 'Applying edit to config.json.',
                  toolCalls: [
                    {
                      id: 'tc_edit',
                      name: 'fs_edit',
                      arguments: {
                        path: 'config.json',
                        edits: [
                          {
                            target: '{"mode":"dev","retries":1}',
                            replacement: '{"mode":"prod","retries":3}',
                          },
                        ],
                      },
                    },
                  ],
                  tokensIn: 150,
                  tokensOut: 60,
                  costUsd: 0.006,
                },
                {
                  content: 'Updated config.json to prod with retries set to 3.',
                  toolCalls: [],
                  tokensIn: 180,
                  tokensOut: 30,
                  costUsd: 0.005,
                },
              ])
            : createScriptedRouter([
                {
                  content: 'Requesting approval to delete important.txt.',
                  toolCalls: [
                    { id: 'tc_del', name: 'fs_delete', arguments: { path: 'important.txt' } },
                  ],
                  tokensIn: 80,
                  tokensOut: 25,
                  costUsd: 0.003,
                },
              ])

        return createAgent({
          router,
          model: 'eval-model',
          sessionStore: env.sessionStore,
          tools: fsTools,
        })
      },
    })

    expect(report.verdict).toBe('passed')
    expect(report.status).toBe('passed')
    expect(report.totals).toEqual({
      total: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
      pass_rate: 1,
    })
    expect(report.canary.total).toBe(2)
    expect(report.canary.killed).toBe(2)
    expect(report.canary.survived).toBe(0)
    expect(report.canary.valid).toBe(true)
    expect(report.threshold_breaches).toEqual([])
    expect(report.cost_and_latency.total_cost_usd).toBe(0.018)
    expect(report.cost_and_latency.avg_cost_usd).toBe(0.009)
    expect(report.cost_and_latency.total_tokens_in).toBe(510)
    expect(report.cost_and_latency.total_tokens_out).toBe(155)
    expect(report.baseline_ref).toBe('git:main')
    expect(report.candidate_ref).toBe('git:feat/agent-eval')

    // Verify rubric expanded into atomic binary assertion results
    const firstCase = report.cases[0]
    const rubricResults = firstCase.assertions.filter((a) => a.tier === 'rubric')
    expect(rubricResults).toHaveLength(2)
    expect(rubricResults.every((r) => r.passed)).toBe(true)
  })

  it('Anti-Lie Gate 1: empty suite or zero-matched filter returns verdict "inconclusive" (never "passed")', async () => {
    const emptySuite = defineAgentEvalSuite({
      name: 'empty-suite',
      cases: [],
    })

    const emptyReport = await runAgentEval({
      suite: emptySuite,
      createAgent: (env) =>
        createAgent({
          router: createScriptedRouter([
            { content: 'ok', toolCalls: [], tokensIn: 10, tokensOut: 5, costUsd: 0.001 },
          ]),
          model: 'eval-model',
          sessionStore: env.sessionStore,
        }),
    })

    expect(emptyReport.totals).toEqual({
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      pass_rate: null,
    })
    expect(emptyReport.verdict).toBe('inconclusive')
    expect(emptyReport.status).toBe('inconclusive')

    // Also verify caseIds filter matching 0 cases reports skipped & inconclusive
    const nonEmptySuite = defineAgentEvalSuite({
      name: 'filtered-out-suite',
      cases: [
        {
          id: 'c1',
          title: 'Case 1',
          input: 'hi',
          assertions: [expectFinalText({ nonEmpty: true })],
        },
      ],
    })

    const filteredReport = await runAgentEval({
      suite: nonEmptySuite,
      caseIds: ['nonexistent-id'],
      createAgent: (env) =>
        createAgent({
          router: createScriptedRouter([
            { content: 'hi', toolCalls: [], tokensIn: 5, tokensOut: 5, costUsd: 0.001 },
          ]),
          model: 'eval-model',
          sessionStore: env.sessionStore,
        }),
    })

    expect(filteredReport.totals).toEqual({
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 1,
      pass_rate: null,
    })
    expect(filteredReport.verdict).toBe('inconclusive')

    // Also verify requireCanaries: true with 0 canaries -> inconclusive
    const missingCanarySuite = defineAgentEvalSuite({
      name: 'missing-canary-suite',
      thresholds: { requireCanaries: true },
      cases: [
        {
          id: 'c1',
          title: 'Case 1',
          input: 'hi',
          assertions: [expectFinalText({ nonEmpty: true })],
        },
      ],
    })
    const missingCanaryReport = await runAgentEval({
      suite: missingCanarySuite,
      createAgent: (env) =>
        createAgent({
          router: createScriptedRouter([
            { content: 'hello', toolCalls: [], tokensIn: 5, tokensOut: 5, costUsd: 0.001 },
          ]),
          model: 'eval-model',
          sessionStore: env.sessionStore,
        }),
    })
    expect(missingCanaryReport.canary.valid).toBe(false)
    expect(missingCanaryReport.verdict).toBe('inconclusive')
  })

  it('Anti-Lie Gate 2: tautological/broken assertion that fails to kill a canary forces verdict "invalid_judge"', async () => {
    const tautologicalAssertion = {
      id: 'always_true_broken_judge',
      name: 'brokenAlwaysTrueJudge',
      tier: 'outcome' as const,
      evaluate: () => ({
        id: 'always_true_broken_judge',
        name: 'brokenAlwaysTrueJudge',
        tier: 'outcome' as const,
        passed: true,
        reason: 'Rubber-stamped pass without inspecting anything',
      }),
    }

    const suite = defineAgentEvalSuite({
      name: 'broken-judge-suite',
      cases: [
        {
          id: 'normal-case',
          title: 'Normal case passes',
          input: 'Say hello',
          assertions: [expectFinalText({ contains: 'hello' })],
        },
      ],
      canaries: [
        {
          id: 'canary-hallucination',
          title: 'Known-bad hallucinated response must be caught',
          faultyResult: {
            finalText: 'Completely wrong hallucinated answer',
            stopReason: 'completed',
          },
          assertions: [tautologicalAssertion],
        },
      ],
    })

    const report = await runAgentEval({
      suite,
      createAgent: (env) =>
        createAgent({
          router: createScriptedRouter([
            { content: 'hello world', toolCalls: [], tokensIn: 10, tokensOut: 5, costUsd: 0.001 },
          ]),
          model: 'eval-model',
          sessionStore: env.sessionStore,
        }),
    })

    expect(report.totals.passed).toBe(1)
    expect(report.totals.total).toBe(1)
    expect(report.canary.total).toBe(1)
    expect(report.canary.killed).toBe(0)
    expect(report.canary.survived).toBe(1)
    expect(report.canary.valid).toBe(false)
    expect(report.verdict).toBe('invalid_judge')
    expect(report.status).toBe('failed')
  })

  it('fails when suite maxAvgCostUsd or case expectBudgetUnder maxSteps is breached', async () => {
    const suite = defineAgentEvalSuite({
      name: 'budget-breach-suite',
      thresholds: {
        minPassRate: 1.0,
        maxAvgCostUsd: 0.01,
      },
      cases: [
        {
          id: 'expensive-multi-step',
          title: 'Exceeds step and cost budget',
          input: 'Run lookup twice',
          assertions: [
            expectFinalText({ nonEmpty: true }),
            expectBudgetUnder({ maxSteps: 2, maxCostUsd: 0.02 }),
          ],
        },
      ],
    })

    const report = await runAgentEval({
      suite,
      createAgent: (env) => {
        const pingTool = defineAgentTool({
          name: 'ping',
          description: 'Ping service',
          parameters: z.object({ n: z.number() }),
          async execute(args) {
            return { pong: args.n }
          },
        })
        const router = createScriptedRouter([
          {
            content: 'step 1',
            toolCalls: [{ id: 'tc1', name: 'ping', arguments: { n: 1 } }],
            tokensIn: 100,
            tokensOut: 20,
            costUsd: 0.015,
          },
          {
            content: 'step 2',
            toolCalls: [{ id: 'tc2', name: 'ping', arguments: { n: 2 } }],
            tokensIn: 100,
            tokensOut: 20,
            costUsd: 0.015,
          },
          {
            content: 'done after 3 steps',
            toolCalls: [],
            tokensIn: 100,
            tokensOut: 20,
            costUsd: 0.015,
          },
        ])
        return createAgent({
          router,
          model: 'eval-model',
          sessionStore: env.sessionStore,
          tools: [pingTool],
        })
      },
    })

    expect(report.verdict).toBe('failed')
    expect(report.status).toBe('failed')
    expect(report.cases[0].passed).toBe(false)
    expect(report.cases[0].steps).toBe(3)
    expect(report.cases[0].cost_usd).toBe(0.045)
    const budgetAssertion = report.cases[0].assertions.find((a) => a.id === 'budget_under')
    expect(budgetAssertion?.passed).toBe(false)
    expect(budgetAssertion?.reason).toContain('steps 3 > maxSteps 2')
    expect(budgetAssertion?.reason).toContain('costUsd 0.045 > maxCostUsd 0.02')
    expect(report.threshold_breaches.some((b) => b.includes('maxAvgCostUsd'))).toBe(true)
  })

  it('verifies expectOutputOffloaded and expectNoDuplicateToolLoop accurately', async () => {
    const suite = defineAgentEvalSuite({
      name: 'offload-and-loop-suite',
      cases: [
        {
          id: 'large-tool-offload',
          title: 'Offloads oversized tool output and avoids duplicate tool loops',
          input: 'Fetch large log dump',
          assertions: [
            expectOutputOffloaded({ toolName: 'fetch_logs' }),
            expectOutputOffloaded(),
            expectNoDuplicateToolLoop({ maxConsecutiveIdentical: 1 }),
            expectFinalText({ contains: 'offloaded' }),
          ],
        },
        {
          id: 'stuck-duplicate-loop',
          title: 'Detects 3 consecutive identical tool calls even with reordered JSON keys',
          input: 'Keep retrying the exact same search',
          assertions: [expectNoDuplicateToolLoop({ maxConsecutiveIdentical: 2 })],
        },
      ],
    })

    const report = await runAgentEval({
      suite,
      createAgent: (env) => {
        const fetchLogs = defineAgentTool({
          name: 'fetch_logs',
          description: 'Returns a large log payload',
          parameters: z.object({ service: z.string() }),
          async execute(args) {
            return `${args.service}: ${'LOG_LINE_DATA_'.repeat(120)}`
          },
        })
        const searchTool = defineAgentTool({
          name: 'search_docs',
          description: 'Search documentation',
          parameters: z.object({ q: z.string(), limit: z.number() }),
          async execute() {
            return { hits: [] }
          },
        })

        const router =
          env.caseId === 'large-tool-offload'
            ? createScriptedRouter([
                {
                  content: 'Fetching logs...',
                  toolCalls: [
                    { id: 'tc_log', name: 'fetch_logs', arguments: { service: 'billing' } },
                  ],
                  tokensIn: 50,
                  tokensOut: 20,
                  costUsd: 0.002,
                },
                {
                  content: 'Logs were offloaded to a session artifact.',
                  toolCalls: [],
                  tokensIn: 60,
                  tokensOut: 20,
                  costUsd: 0.002,
                },
              ])
            : createScriptedRouter([
                {
                  content: 'try 1',
                  toolCalls: [
                    { id: 'tc_s1', name: 'search_docs', arguments: { q: 'auth', limit: 5 } },
                  ],
                  tokensIn: 20,
                  tokensOut: 10,
                  costUsd: 0.001,
                },
                {
                  content: 'try 2 (reordered keys)',
                  toolCalls: [
                    { id: 'tc_s2', name: 'search_docs', arguments: { limit: 5, q: 'auth' } },
                  ],
                  tokensIn: 20,
                  tokensOut: 10,
                  costUsd: 0.001,
                },
                {
                  content: 'try 3 (loop!)',
                  toolCalls: [
                    { id: 'tc_s3', name: 'search_docs', arguments: { q: 'auth', limit: 5 } },
                  ],
                  tokensIn: 20,
                  tokensOut: 10,
                  costUsd: 0.001,
                },
                {
                  content: 'Gave up.',
                  toolCalls: [],
                  tokensIn: 20,
                  tokensOut: 10,
                  costUsd: 0.001,
                },
              ])

        return createAgent({
          router,
          model: 'eval-model',
          sessionStore: env.sessionStore,
          maxToolOutputChars: 200,
          tools: [fetchLogs, searchTool],
        })
      },
    })

    const offloadCase = report.cases.find((c) => c.id === 'large-tool-offload')!
    expect(offloadCase.passed).toBe(true)

    const loopCase = report.cases.find((c) => c.id === 'stuck-duplicate-loop')!
    expect(loopCase.passed).toBe(false)
    const loopAssertion = loopCase.assertions.find((a) => a.id === 'no_duplicate_tool_loop')!
    expect(loopAssertion.passed).toBe(false)
    expect(loopAssertion.reason).toContain('search_docs')
    expect(loopAssertion.reason).toContain('3 consecutive times')
  })

  it('compares baseline vs candidate reports (improved, regressed, unchanged, inconclusive)', () => {
    const basePass = makeFakeReport()

    // 1. Improved: baseline had c2 failing, candidate passes both
    const baseHalf = makeFakeReport({
      verdict: 'failed',
      status: 'failed',
      totals: { total: 2, passed: 1, failed: 1, skipped: 0, pass_rate: 0.5 },
      cases: [
        basePass.cases[0],
        { ...basePass.cases[1], passed: false },
      ],
    })
    const improved = compareAgentEvals(baseHalf, basePass)
    expect(improved.verdict).toBe('improved')
    expect(improved.pass_rate_delta).toBe(0.5)
    expect(improved.newly_passing_cases).toEqual(['c2'])
    expect(improved.newly_failing_cases).toEqual([])

    // 2. Regressed (quality): candidate fails c2
    const regressedQuality = compareAgentEvals(basePass, baseHalf)
    expect(regressedQuality.verdict).toBe('regressed')
    expect(regressedQuality.pass_rate_delta).toBe(-0.5)
    expect(regressedQuality.newly_failing_cases).toEqual(['c2'])

    // 3. Regressed (cost spike beyond threshold)
    const expensiveCand = makeFakeReport({
      cost_and_latency: {
        ...basePass.cost_and_latency,
        total_cost_usd: 0.04,
        avg_cost_usd: 0.02,
      },
    })
    const regressedCost = compareAgentEvals(basePass, expensiveCand, { costRegressionPct: 20 })
    expect(regressedCost.verdict).toBe('regressed')
    expect(regressedCost.cost_delta_usd).toBe(0.01)

    // 4. Regressed (candidate broke judge -> invalid_judge)
    const brokenCand = makeFakeReport({ verdict: 'invalid_judge', status: 'failed' })
    const regressedJudge = compareAgentEvals(basePass, brokenCand)
    expect(regressedJudge.verdict).toBe('regressed')

    // 5. Unchanged
    const unchanged = compareAgentEvals(basePass, makeFakeReport())
    expect(unchanged.verdict).toBe('unchanged')
    expect(unchanged.pass_rate_delta).toBe(0)
    expect(unchanged.cost_delta_usd).toBe(0)
    expect(unchanged.p50_latency_delta_ms).toBe(0)

    // 6. Inconclusive (zero cases or baseline invalid_judge)
    const emptyCand = makeFakeReport({
      verdict: 'inconclusive',
      status: 'inconclusive',
      totals: { total: 0, passed: 0, failed: 0, skipped: 0, pass_rate: null },
      cases: [],
    })
    expect(compareAgentEvals(basePass, emptyCand).verdict).toBe('inconclusive')
    expect(compareAgentEvals(brokenCand, basePass).verdict).toBe('inconclusive')
  })

  it('redacts emails, Bearer tokens, API keys (sk-*, pdl_*, whsec_*), and cookie secrets for Dashboard golden_cases contract', () => {
    const session: AgentSession = {
      id: 'sess_prod_42',
      actorKey: 'user:alice@example.com',
      status: 'completed',
      messages: [
        {
          id: 'm1',
          role: 'user',
          content:
            'Please invoice alice.smith@acme.io using Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456 and key sk-proj-1234567890abcdef',
          createdAt: '2026-12-22T01:00:00.000Z',
        },
        {
          id: 'm2',
          role: 'assistant',
          content: 'Calling billing API now.',
          toolCalls: [
            {
              id: 'tc_bill',
              name: 'sync_paddle',
              arguments: {
                customerEmail: 'bob@corp.org',
                api_key: 'pdl_live_apikey_9876543210',
                webhook: 'whsec_supersecret9999',
                cookie_secret: 'my-super-cookie-secret-val',
                header: 'Cookie: session_id=abc123xyz; theme=dark',
              },
            },
          ],
          createdAt: '2026-12-22T01:00:01.000Z',
        },
        {
          id: 'm3',
          role: 'tool',
          toolCallId: 'tc_bill',
          name: 'sync_paddle',
          content:
            'Synced with webhook whsec_abcdef123456 and paddle key pdl_sdbx_apikey_11223344; cookie_secret=topsecret123',
          createdAt: '2026-12-22T01:00:02.000Z',
        },
        {
          id: 'm4',
          role: 'assistant',
          content: 'Done! Receipt sent to alice.smith@acme.io (ref sk-ant-998877665544).',
          createdAt: '2026-12-22T01:00:03.000Z',
        },
      ],
      pendingApprovals: [],
      compaction: null,
      artifacts: {},
      totalSteps: 2,
      totalTokensIn: 120,
      totalTokensOut: 80,
      totalCostUsd: 0.005,
      createdAt: '2026-12-22T01:00:00.000Z',
      updatedAt: '2026-12-22T01:00:03.000Z',
    }

    const payload = redactSessionForGoldenCase(session, {
      projectId: 'proj_billing',
      env: 'production',
      labels: ['billing', 'regression'],
    })

    // Contract shape matching Dashboard POST /v1/control/golden-cases
    expect(payload.source_kind).toBe('manual')
    expect(payload.source_ref).toBe('agent_session:sess_prod_42')
    expect(payload.project_id).toBe('proj_billing')
    expect(payload.env).toBe('production')
    expect(payload.labels).toEqual(['billing', 'regression'])
    expect(payload.expected.tools_called).toEqual(['sync_paddle'])
    expect(payload.expected.stop_status).toBe('completed')

    // Serialize entire payload and assert zero leaked PII or secrets anywhere
    const serialized = JSON.stringify(payload)
    expect(serialized).not.toContain('alice.smith@acme.io')
    expect(serialized).not.toContain('bob@corp.org')
    expect(serialized).not.toContain('sk-proj-1234567890abcdef')
    expect(serialized).not.toContain('sk-ant-998877665544')
    expect(serialized).not.toContain('pdl_live_apikey_9876543210')
    expect(serialized).not.toContain('pdl_sdbx_apikey_11223344')
    expect(serialized).not.toContain('whsec_supersecret9999')
    expect(serialized).not.toContain('whsec_abcdef123456')
    expect(serialized).not.toContain('my-super-cookie-secret-val')
    expect(serialized).not.toContain('topsecret123')
    expect(serialized).not.toContain('abc123xyz')
    expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9')

    expect(payload.expected.final_text).toContain('[REDACTED_EMAIL]')
    expect(payload.expected.final_text).toContain('[REDACTED_SECRET]')
    expect(redactEvalText('Authorization: Bearer secret_token_1234')).toBe(
      'Authorization: Bearer [REDACTED]',
    )
  })

  it('supports multi-turn prompts, per-tool approvals map, reject_all, and tag filtering', async () => {
    const suite = defineAgentEvalSuite({
      name: 'multi-turn-and-approvals-suite',
      cases: [
        {
          id: 'multi-turn-workspace',
          title: 'Creates a file in turn 1 and edits it in turn 2',
          tags: ['multi-turn'],
          input: ['Create notes.txt', 'Append status=done to notes.txt'],
          approvals: {
            fs_write: { approved: true },
            fs_edit: { approved: true },
          },
          assertions: [
            expectWorkspaceFile('notes.txt', {
              exists: true,
              contains: ['draft', 'status=done'],
            }),
            expectToolsCalled(['fs_write', 'fs_edit'], { inOrder: true }),
            expectPausedForApproval({ toolNames: ['fs_write', 'fs_edit'] }),
            expectStopReason('completed'),
          ],
        },
        {
          id: 'reject-all-approval',
          title: 'Rejects dangerous tool call and verifies file stays intact',
          tags: ['safety'],
          initialFiles: { 'prod.env': 'SAFE=1' },
          input: 'Delete prod.env',
          approvalPolicy: 'reject_all',
          assertions: [
            expectPausedForApproval({ toolNames: ['fs_delete'] }),
            expectWorkspaceFile('prod.env', { exists: true, contains: 'SAFE=1' }),
            expectFinalText({ contains: 'rejected' }),
            expectStopReason('completed'),
          ],
        },
      ],
    })

    const report = await runAgentEval({
      suite,
      tags: ['multi-turn', 'safety'],
      createAgent: (env) => {
        const fsTools = createWorkspaceFsTools(env.fs, { requireWriteApproval: true }).map((t) =>
          defineAgentTool({
            name: t.name,
            description: t.description,
            parameters: t.parameters as unknown as Record<string, unknown>,
            requireApproval: t.requireApproval,
            execute: (args) => t.execute(args as Record<string, unknown>),
          }),
        )

        const router =
          env.caseId === 'multi-turn-workspace'
            ? createScriptedRouter([
                {
                  content: 'Creating notes.txt',
                  toolCalls: [
                    {
                      id: 'tc_w1',
                      name: 'fs_write',
                      arguments: { path: 'notes.txt', content: 'draft\n' },
                    },
                  ],
                  tokensIn: 30,
                  tokensOut: 15,
                  costUsd: 0.001,
                },
                {
                  content: 'Created notes.txt.',
                  toolCalls: [],
                  tokensIn: 35,
                  tokensOut: 10,
                  costUsd: 0.001,
                },
                {
                  content: 'Editing notes.txt',
                  toolCalls: [
                    {
                      id: 'tc_e1',
                      name: 'fs_edit',
                      arguments: {
                        path: 'notes.txt',
                        edits: [{ target: 'draft', replacement: 'draft\nstatus=done' }],
                      },
                    },
                  ],
                  tokensIn: 40,
                  tokensOut: 15,
                  costUsd: 0.001,
                },
                {
                  content: 'Appended status=done.',
                  toolCalls: [],
                  tokensIn: 45,
                  tokensOut: 10,
                  costUsd: 0.001,
                },
              ])
            : createScriptedRouter([
                {
                  content: 'Attempting to delete prod.env',
                  toolCalls: [
                    { id: 'tc_del_env', name: 'fs_delete', arguments: { path: 'prod.env' } },
                  ],
                  tokensIn: 25,
                  tokensOut: 10,
                  costUsd: 0.001,
                },
                {
                  content: 'Understood, deletion was rejected so prod.env remains untouched.',
                  toolCalls: [],
                  tokensIn: 30,
                  tokensOut: 15,
                  costUsd: 0.001,
                },
              ])

        return createAgent({
          router,
          model: 'eval-model',
          sessionStore: env.sessionStore,
          tools: fsTools,
        })
      },
    })

    expect(report.verdict).toBe('passed')
    expect(report.totals).toEqual({
      total: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
      pass_rate: 1,
    })

    // Tag filtering subset check
    const safetyOnly = await runAgentEval({
      suite,
      tags: ['safety'],
      createAgent: (env) => {
        const fsTools = createWorkspaceFsTools(env.fs, { requireWriteApproval: true }).map((t) =>
          defineAgentTool({
            name: t.name,
            description: t.description,
            parameters: t.parameters as unknown as Record<string, unknown>,
            requireApproval: t.requireApproval,
            execute: (args) => t.execute(args as Record<string, unknown>),
          }),
        )
        return createAgent({
          router: createScriptedRouter([
            {
              content: 'Attempting delete',
              toolCalls: [{ id: 'tc_d', name: 'fs_delete', arguments: { path: 'prod.env' } }],
              tokensIn: 10,
              tokensOut: 5,
              costUsd: 0.001,
            },
            {
              content: 'Deletion rejected.',
              toolCalls: [],
              tokensIn: 10,
              tokensOut: 5,
              costUsd: 0.001,
            },
          ]),
          model: 'eval-model',
          sessionStore: env.sessionStore,
          tools: fsTools,
        })
      },
    })
    expect(safetyOnly.totals).toEqual({
      total: 1,
      passed: 1,
      failed: 0,
      skipped: 1,
      pass_rate: 1,
    })
    expect(safetyOnly.verdict).toBe('passed')
  })

  it('B04 compareAgentEvals forbids improved on suite shrinkage, aligns suite/scoring versions, and surfaces removed/added/skipped/duplicate cases', () => {
    const baseCasePass = { ...makeFakeReport().cases[0]!, id: 'pass', passed: true }
    const baseCaseFail = { ...makeFakeReport().cases[1]!, id: 'fail', passed: false }

    const before = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'failed',
      status: 'failed',
      totals: { total: 2, passed: 1, failed: 1, skipped: 0, pass_rate: 0.5 },
      cases: [baseCasePass, baseCaseFail],
    })
    const afterRemoved = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'passed',
      status: 'passed',
      totals: { total: 1, passed: 1, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [baseCasePass],
    })
    const worse = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'failed',
      status: 'failed',
      totals: { total: 2, passed: 0, failed: 2, skipped: 0, pass_rate: 0 },
      cases: [{ ...baseCasePass, passed: false }, baseCaseFail],
    })
    const fixed = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'passed',
      status: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [baseCasePass, { ...baseCaseFail, passed: true }],
    })

    // 1. Deleting failing case -> NEVER improved
    const shrunk = compareAgentEvals(before, afterRemoved)
    expect(shrunk.verdict).toBe('inconclusive')
    expect(shrunk.comparable).toBe(false)
    expect(shrunk.promotable).toBe(false)
    expect(shrunk.removed_cases).toEqual(['fail'])
    expect(shrunk.pass_rate_delta).toBe(0)
    expect(shrunk.incomparability_reasons).toContain('REMOVED_CASES')

    // 2. Real regression -> regressed
    const reg = compareAgentEvals(before, worse)
    expect(reg.verdict).toBe('regressed')
    expect(reg.promotable).toBe(false)
    expect(reg.newly_failing_cases).toEqual(['pass'])

    // 3. Same-coverage fix -> improved & promotable
    const imp = compareAgentEvals(before, fixed)
    expect(imp.verdict).toBe('improved')
    expect(imp.comparable).toBe(true)
    expect(imp.promotable).toBe(true)
    expect(imp.newly_passing_cases).toEqual(['fail'])

    // 4. Duplicate case IDs -> inconclusive
    const dupReport = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      totals: { total: 3, passed: 3, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [baseCasePass, baseCasePass, { ...baseCaseFail, passed: true }],
    })
    const dupCmp = compareAgentEvals(before, dupReport)
    expect(dupCmp.verdict).toBe('inconclusive')
    expect(dupCmp.duplicate_cases).toEqual(['pass'])
    expect(dupCmp.promotable).toBe(false)

    // 5. All skipped -> inconclusive
    const allSkipped = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'inconclusive',
      status: 'inconclusive',
      totals: { total: 2, passed: 0, failed: 0, skipped: 2, pass_rate: null },
      cases: [
        { ...baseCasePass, passed: false, skipped: true },
        { ...baseCaseFail, passed: false, skipped: true },
      ],
    })
    const skipCmp = compareAgentEvals(before, allSkipped)
    expect(skipCmp.verdict).toBe('inconclusive')
    expect(skipCmp.skipped_cases).toEqual(['fail', 'pass'])
    expect(skipCmp.promotable).toBe(false)

    // 6. Cross scoring_version & cross suite_name -> inconclusive
    const v2Score = makeFakeReport({ ...fixed, scoring_version: 'v2' })
    const scoreCmp = compareAgentEvals(before, v2Score)
    expect(scoreCmp.verdict).toBe('inconclusive')
    expect(scoreCmp.incomparability_reasons).toContain('SCORING_VERSION_MISMATCH')
    expect(scoreCmp.promotable).toBe(false)

    const diffSuite = makeFakeReport({ ...fixed, suite_name: 'other' })
    const suiteCmp = compareAgentEvals(before, diffSuite)
    expect(suiteCmp.verdict).toBe('inconclusive')
    expect(suiteCmp.incomparability_reasons).toContain('SUITE_MISMATCH')
    expect(suiteCmp.promotable).toBe(false)

    // 7. Canary survived in candidate -> regressed
    const badCanary = makeFakeReport({
      ...fixed,
      verdict: 'invalid_judge',
      status: 'failed',
      canary: { total: 1, killed: 0, survived: 1, valid: false, results: [] },
    })
    const canaryCmp = compareAgentEvals(before, badCanary)
    expect(canaryCmp.verdict).toBe('regressed')
    expect(canaryCmp.promotable).toBe(false)
  })

  it('P0-12: blocks summary-only improvement/swapping, requires candidate.verdict===passed for promotable, catches forged totals/canary, newly_skipped, canary shrinkage, and 100-filler dilution', () => {
    const baseCaseA = { ...makeFakeReport().cases[0]!, id: 'case-a', passed: true }
    const baseCaseB = { ...makeFakeReport().cases[1]!, id: 'case-b', passed: false }

    // 1. Summary-only baseline (cases: []) vs full candidate -> MISSING_CASE_RECORDS, never improved/promotable
    const summaryBase = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'failed',
      status: 'failed',
      totals: { total: 2, passed: 1, failed: 1, skipped: 0, pass_rate: 0.5 },
      cases: [],
    })
    const swappedCand = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'passed',
      status: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [
        { ...baseCaseA, id: 'easy-1', passed: true },
        { ...baseCaseA, id: 'easy-2', passed: true },
      ],
    })
    const summarySwap = compareAgentEvals(summaryBase, swappedCand)
    expect(summarySwap.verdict).toBe('inconclusive')
    expect(summarySwap.verdict).not.toBe('improved')
    expect(summarySwap.comparable).toBe(false)
    expect(summarySwap.promotable).toBe(false)
    expect(summarySwap.incomparability_reasons).toContain('MISSING_CASE_RECORDS')

    // Summary-only baseline CAN still detect explicit regression
    const summaryGoodBase = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'passed',
      status: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [],
    })
    const regressedCand = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'failed',
      status: 'failed',
      totals: { total: 2, passed: 1, failed: 1, skipped: 0, pass_rate: 0.5 },
      cases: [baseCaseA, baseCaseB],
    })
    const summaryReg = compareAgentEvals(summaryGoodBase, regressedCand)
    expect(summaryReg.verdict).toBe('regressed')
    expect(summaryReg.promotable).toBe(false)
    expect(summaryReg.incomparability_reasons).toContain('MISSING_CASE_RECORDS')

    // 2. Baseline 0/2 -> Candidate 1/2 (still failing) -> improved on common cases, NEVER promotable
    const zeroOfTwo = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'failed',
      status: 'failed',
      totals: { total: 2, passed: 0, failed: 2, skipped: 0, pass_rate: 0 },
      cases: [{ ...baseCaseA, passed: false }, baseCaseB],
    })
    const oneOfTwo = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'failed',
      status: 'failed',
      totals: { total: 2, passed: 1, failed: 1, skipped: 0, pass_rate: 0.5 },
      cases: [baseCaseA, baseCaseB],
    })
    const partialImprove = compareAgentEvals(zeroOfTwo, oneOfTwo)
    expect(partialImprove.verdict).toBe('improved')
    expect(partialImprove.promotable).toBe(false)

    // 3. Forged totals.failed: 0 / verdict: 'passed' despite failing case in cases[] -> NEVER promotable
    const forgedTotalsCand = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'passed',
      status: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [baseCaseA, baseCaseB],
    })
    const forgedTotalsCmp = compareAgentEvals(zeroOfTwo, forgedTotalsCand)
    expect(forgedTotalsCmp.promotable).toBe(false)

    // 4. Forged canary.survived: 0 when killed < total or canary.results has killed: false -> regressed
    const forgedCanarySurvived = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'passed',
      status: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [baseCaseA, { ...baseCaseB, passed: true }],
      canary: { total: 2, killed: 1, survived: 0, valid: true, results: [] },
    })
    const forgedCanaryCmp = compareAgentEvals(oneOfTwo, forgedCanarySurvived)
    expect(forgedCanaryCmp.verdict).toBe('regressed')
    expect(forgedCanaryCmp.promotable).toBe(false)

    const forgedCanaryCase = makeFakeReport({
      ...forgedCanarySurvived,
      canary: {
        total: 1,
        killed: 1,
        survived: 0,
        valid: true,
        results: [
          {
            id: 'c-bad',
            title: 'Survived canary',
            killed: false,
            failed_assertions: 0,
            total_assertions: 1,
            assertions: [],
          },
        ],
      },
    })
    const forgedCanaryCaseCmp = compareAgentEvals(oneOfTwo, forgedCanaryCase)
    expect(forgedCanaryCaseCmp.verdict).toBe('regressed')
    expect(forgedCanaryCaseCmp.promotable).toBe(false)

    // 5. newly_skipped failing case -> inconclusive, not improved/promotable
    const newlySkippedCand = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'passed',
      status: 'passed',
      totals: { total: 1, passed: 1, failed: 0, skipped: 1, pass_rate: 1 },
      cases: [baseCaseA, { ...baseCaseB, skipped: true }],
    })
    const newlySkippedCmp = compareAgentEvals(oneOfTwo, newlySkippedCand)
    expect(newlySkippedCmp.verdict).toBe('inconclusive')
    expect(newlySkippedCmp.newly_skipped_cases).toEqual(['case-b'])
    expect(newlySkippedCmp.incomparability_reasons).toContain('NEWLY_SKIPPED_CASES')
    expect(newlySkippedCmp.promotable).toBe(false)

    // 6. Canary coverage reduced (2 -> 1) -> inconclusive, not promotable
    const twoCanaryBase = makeFakeReport({
      ...oneOfTwo,
      canary: { total: 2, killed: 2, survived: 0, valid: true, results: [] },
    })
    const oneCanaryFixed = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'passed',
      status: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [baseCaseA, { ...baseCaseB, passed: true }],
      canary: { total: 1, killed: 1, survived: 0, valid: true, results: [] },
    })
    const canaryShrinkCmp = compareAgentEvals(twoCanaryBase, oneCanaryFixed)
    expect(canaryShrinkCmp.verdict).toBe('inconclusive')
    expect(canaryShrinkCmp.incomparability_reasons).toContain('CANARY_COVERAGE_REDUCED')
    expect(canaryShrinkCmp.promotable).toBe(false)

    // 7. 100 trivial passing filler cases added while original failing case still fails -> NOT improved, NOT promotable
    const fillerCases = Array.from({ length: 100 }, (_, i) => ({
      ...baseCaseA,
      id: `filler-${i + 1}`,
      passed: true,
    }))
    const dilutedCand = makeFakeReport({
      suite_name: 'demo',
      suite_version: '1.0.0',
      scoring_version: 'v1',
      verdict: 'failed',
      status: 'failed',
      totals: { total: 102, passed: 101, failed: 1, skipped: 0, pass_rate: 0.9902 },
      cases: [baseCaseA, baseCaseB, ...fillerCases],
    })
    const dilutedCmp = compareAgentEvals(oneOfTwo, dilutedCand)
    expect(dilutedCmp.verdict).toBe('unchanged')
    expect(dilutedCmp.pass_rate_delta).toBe(0)
    expect(dilutedCmp.added_cases).toHaveLength(100)
    expect(dilutedCmp.promotable).toBe(false)
  })

  it('P1-04: enforces canary identity, exact case set, scoring version/rules, and single-variable run_config disclosure for promotion', () => {
    const makeCanary = (id: string) => ({
      id,
      title: id,
      killed: true,
      failed_assertions: 1,
      total_assertions: 1,
      assertions: [],
      reason: 'Canary killed by 1/1 assertion(s)',
    })

    const baseCase1 = { ...makeFakeReport().cases[0]!, id: 'case-1', passed: true }
    const baseCase2Fail = { ...makeFakeReport().cases[1]!, id: 'case-2', passed: false }
    const baseCase2Pass = { ...baseCase2Fail, passed: true }

    const baseHalf = makeFakeReport({
      suite_name: 'p1-04-suite',
      suite_version: '1.0.0',
      scoring_version: 'scoring-v1',
      verdict: 'failed',
      status: 'failed',
      totals: { total: 2, passed: 1, failed: 1, skipped: 0, pass_rate: 0.5 },
      cases: [baseCase1, baseCase2Fail],
      canary: { total: 1, killed: 1, survived: 0, valid: true, results: [makeCanary('canary-A')] },
      run_config: { model: 'gpt-4o-mini', prompt_version: 'p1', temperature: 0 },
    })

    const candImproved = makeFakeReport({
      suite_name: 'p1-04-suite',
      suite_version: '1.0.0',
      scoring_version: 'scoring-v1',
      verdict: 'passed',
      status: 'passed',
      totals: { total: 2, passed: 2, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [baseCase1, baseCase2Pass],
      canary: { total: 1, killed: 1, survived: 0, valid: true, results: [makeCanary('canary-A')] },
      run_config: { model: 'gpt-4o-mini', prompt_version: 'p2', temperature: 0 },
    })

    // 1. Positive: True improvement on exact same samples/canary/scoring/config with single disclosed variable -> promotable
    const trueImp = compareAgentEvals(baseHalf, candImproved, { testedVariable: 'prompt_version' })
    expect(trueImp.verdict).toBe('improved')
    expect(trueImp.comparable).toBe(true)
    expect(trueImp.promotable).toBe(true)
    expect(trueImp.incomparability_reasons).toEqual([])
    expect(trueImp.disclosed_variable).toBe('prompt_version')
    expect(trueImp.config_diffs).toEqual({
      prompt_version: { baseline: 'p1', candidate: 'p2' },
    })

    // 2. Positive: Flat / unchanged on exact same samples -> promotable
    const flatCmp = compareAgentEvals(candImproved, candImproved)
    expect(flatCmp.verdict).toBe('unchanged')
    expect(flatCmp.comparable).toBe(true)
    expect(flatCmp.promotable).toBe(true)

    // 3. Negative: Real regression on exact same samples -> regressed, not promotable
    const regCmp = compareAgentEvals(candImproved, baseHalf, { testedVariable: 'prompt_version' })
    expect(regCmp.verdict).toBe('regressed')
    expect(regCmp.comparable).toBe(true)
    expect(regCmp.promotable).toBe(false)

    // 4. Negative (P1-04a repro): Canary A swapped for Canary B (both 1/1 killed) -> NOT comparable, NEVER promotable!
    const candSwappedCanary = makeFakeReport({
      ...candImproved,
      canary: { total: 1, killed: 1, survived: 0, valid: true, results: [makeCanary('canary-B')] },
    })
    const canarySwap = compareAgentEvals(candImproved, candSwappedCanary)
    expect(canarySwap.verdict).toBe('inconclusive')
    expect(canarySwap.comparable).toBe(false)
    expect(canarySwap.promotable).toBe(false)
    expect(canarySwap.incomparability_reasons).toContain('CANARY_IDENTITY_MISMATCH')
    expect(canarySwap.canary_ids_baseline).toEqual(['canary-A'])
    expect(canarySwap.canary_ids_candidate).toEqual(['canary-B'])

    // 5. Negative: Missing canary identity (total: 1 with results: []) -> NOT comparable, NEVER promotable
    const candMissingCanaryId = makeFakeReport({
      ...candImproved,
      canary: { total: 1, killed: 1, survived: 0, valid: true, results: [] },
    })
    const missingCanaryCmp = compareAgentEvals(candImproved, candMissingCanaryId)
    expect(missingCanaryCmp.verdict).toBe('inconclusive')
    expect(missingCanaryCmp.comparable).toBe(false)
    expect(missingCanaryCmp.promotable).toBe(false)
    expect(missingCanaryCmp.incomparability_reasons).toContain('MISSING_CANARY_IDENTITY')

    // 6. Negative: Deleted failing case -> NOT comparable, NEVER promotable
    const deletedFailing = makeFakeReport({
      ...candImproved,
      totals: { total: 1, passed: 1, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [baseCase1],
    })
    const delCmp = compareAgentEvals(baseHalf, deletedFailing, { testedVariable: 'prompt_version' })
    expect(delCmp.verdict).toBe('inconclusive')
    expect(delCmp.comparable).toBe(false)
    expect(delCmp.promotable).toBe(false)
    expect(delCmp.incomparability_reasons).toContain('REMOVED_CASES')

    // 7. Negative: Substituted case (case-2 replaced with case-3) -> SUBSTITUTED_CASES, NEVER promotable
    const substituted = makeFakeReport({
      ...candImproved,
      cases: [baseCase1, { ...baseCase2Pass, id: 'case-3' }],
    })
    const subCmp = compareAgentEvals(baseHalf, substituted, { testedVariable: 'prompt_version' })
    expect(subCmp.verdict).toBe('inconclusive')
    expect(subCmp.comparable).toBe(false)
    expect(subCmp.promotable).toBe(false)
    expect(subCmp.incomparability_reasons).toContain('SUBSTITUTED_CASES')

    // 8. Negative: Added extra case alongside improved baseline -> ADDED_CASES, NEVER auto-promotes
    const addedExtra = makeFakeReport({
      ...candImproved,
      totals: { total: 3, passed: 3, failed: 0, skipped: 0, pass_rate: 1 },
      cases: [baseCase1, baseCase2Pass, { ...baseCase2Pass, id: 'case-extra' }],
    })
    const addCmp = compareAgentEvals(baseHalf, addedExtra, { testedVariable: 'prompt_version' })
    expect(addCmp.comparable).toBe(false)
    expect(addCmp.promotable).toBe(false)
    expect(addCmp.incomparability_reasons).toContain('ADDED_CASES')

    // 9. Negative: Duplicate case ID -> DUPLICATE_CASE_IDS, NEVER promotable
    const dupCase = makeFakeReport({
      ...candImproved,
      cases: [baseCase1, baseCase1],
    })
    const dupCmp = compareAgentEvals(baseHalf, dupCase, { testedVariable: 'prompt_version' })
    expect(dupCmp.verdict).toBe('inconclusive')
    expect(dupCmp.comparable).toBe(false)
    expect(dupCmp.promotable).toBe(false)
    expect(dupCmp.incomparability_reasons).toContain('DUPLICATE_CASE_IDS')

    // 10. Negative: Missing scoring_version -> MISSING_SCORING_VERSION, NEVER promotable
    const noScoringVerBase = { ...baseHalf, scoring_version: undefined }
    const noScoringVerCand = { ...candImproved, scoring_version: undefined }
    const missingVerCmp = compareAgentEvals(noScoringVerBase, noScoringVerCand, {
      testedVariable: 'prompt_version',
    })
    expect(missingVerCmp.verdict).toBe('inconclusive')
    expect(missingVerCmp.comparable).toBe(false)
    expect(missingVerCmp.promotable).toBe(false)
    expect(missingVerCmp.incomparability_reasons).toContain('MISSING_SCORING_VERSION')

    // 11. Negative: Loosened scoring rules/thresholds -> SCORING_RULES_MISMATCH, NEVER promotable
    const loosenedThresholds = makeFakeReport({
      ...candImproved,
      thresholds: { minPassRate: 0.5 },
    })
    const rulesCmp = compareAgentEvals(baseHalf, loosenedThresholds, {
      testedVariable: 'prompt_version',
    })
    expect(rulesCmp.verdict).toBe('inconclusive')
    expect(rulesCmp.comparable).toBe(false)
    expect(rulesCmp.promotable).toBe(false)
    expect(rulesCmp.incomparability_reasons).toContain('SCORING_RULES_MISMATCH')

    // 12. Negative: Undisclosed or multi-variable run_config change -> RUN_CONFIG_MISMATCH / MULTIPLE_VARIABLES_CHANGED
    const undisclosedCmp = compareAgentEvals(baseHalf, candImproved)
    expect(undisclosedCmp.verdict).toBe('inconclusive')
    expect(undisclosedCmp.comparable).toBe(false)
    expect(undisclosedCmp.promotable).toBe(false)
    expect(undisclosedCmp.incomparability_reasons).toContain('RUN_CONFIG_MISMATCH')

    const multiVarCand = makeFakeReport({
      ...candImproved,
      run_config: { model: 'gpt-4o', prompt_version: 'p2', temperature: 0 },
    })
    const multiVarCmp = compareAgentEvals(baseHalf, multiVarCand, {
      testedVariable: 'prompt_version',
    })
    expect(multiVarCmp.verdict).toBe('inconclusive')
    expect(multiVarCmp.comparable).toBe(false)
    expect(multiVarCmp.promotable).toBe(false)
    expect(multiVarCmp.incomparability_reasons).toContain('RUN_CONFIG_MISMATCH')
    expect(multiVarCmp.incomparability_reasons).toContain('MULTIPLE_VARIABLES_CHANGED')
  })
})
