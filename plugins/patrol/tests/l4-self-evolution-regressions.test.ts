import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { EvalEngine, resolveCurrentSdkVersion, signHumanApprovalToken } from '../src/index.js'
import { execute as executePatrol } from '../entry.mjs'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-l4-reg-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const savedEnv: Record<string, string | undefined> = {}
function setTempEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key]
  }
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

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

async function startStrictMockDashboard(seed: {
  loopLogs?: Record<string, unknown>[]
  evolutionProposals?: Record<string, unknown>[]
} = {}): Promise<{
  server: Server
  baseUrl: string
  queries: string[]
  close: () => Promise<void>
}> {
  const queries: string[] = []
  const loopLogs = [...(seed.loopLogs ?? [])]
  const evolutionProposals = [...(seed.evolutionProposals ?? [])]

  const server = createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    if (method !== 'GET') await readBody(req)

    if (method === 'GET' && pathname === '/v1/control/loop-logs') {
      queries.push(parsedUrl.search)
      const projectId = parsedUrl.searchParams.get('project_id')
      const workflowId = parsedUrl.searchParams.get('workflow_id')
      const runId = parsedUrl.searchParams.get('run_id')
      const env = parsedUrl.searchParams.get('env')
      const filtered = loopLogs.filter((l) => {
        if (projectId && l.project_id !== projectId) return false
        if (workflowId && l.workflow_id !== workflowId) return false
        if (runId && l.run_id !== runId) return false
        if (env && l.env && l.env !== env) return false
        return true
      })
      return sendJson(res, 200, { logs: filtered })
    }

    if (method === 'GET' && pathname === '/v1/control/evolution/proposals') {
      return sendJson(res, 200, { proposals: evolutionProposals })
    }

    if (method === 'POST' && pathname === '/v1/control/evaluations') {
      return sendJson(res, 200, { ok: true })
    }

    return sendJson(res, 404, { error: 'not_found' })
  })

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0

  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    queries,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      }),
  }
}

function makeLoopLog(overrides: Record<string, unknown> = {}) {
  return {
    log_id: `llog-${Math.random().toString(36).slice(2, 10)}`,
    loop_id: 'L1_saas_qa_repair' as const,
    workflow_id: 'cli:growth',
    project_id: 'hscodekit',
    env: 'sandbox' as const,
    ticket_id: 'cli-interactive',
    run_id: 'run-cli-1',
    attempt_id: 'attempt-1',
    step_id: 'growth.change.log',
    phase: 'detect' as const,
    graph_node_ids: [],
    agent_id: 'cli-local',
    model_profile_id: 'deterministic-cli',
    command: 'growth.change.log',
    duration_ms: 25,
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: 0,
    outcome: 'failed' as const,
    verdict: 'not_applicable' as const,
    failure_category: 'tool_or_cli_error' as const,
    failure_code: null as string | null,
    retry_of: null,
    caused_by_log_id: null,
    artifact_refs: [] as string[],
    created_at: '2026-12-21T12:00:00Z',
    ...overrides,
  }
}

describe('L4 Self-Evolution Defect Regressions (TK-f1f19c3957d9, TK-995f8caabc6b, TK-1c87ddbcb880)', () => {
  it('TK-f1f19c3957d9: classifies MISSING_*, INVALID_*, UNKNOWN_*, category=args, and exit_code=2 errors into ignored_user_input_errors while preserving >=3 schema/skill mismatch escalation and real SDK bugs', async () => {
    const evalEngine = new EvalEngine()

    const logs = [
      // MISSING_* user input errors (even repeated >= 3x WITHOUT skill/schema ref must stay ignored)
      makeLoopLog({ log_id: 'l-ms-1', failure_code: 'MISSING_CHANGE_SUMMARY', command: 'growth.change.log' }),
      makeLoopLog({ log_id: 'l-ms-2', failure_code: 'MISSING_CHANGE_SUMMARY', command: 'growth.change.log' }),
      makeLoopLog({ log_id: 'l-ms-3', failure_code: 'MISSING_CHANGE_SUMMARY', command: 'growth.change.log' }),
      makeLoopLog({ log_id: 'l-mc-1', failure_code: 'MISSING_CHANGE_ID', command: 'growth.change.show' }),
      makeLoopLog({ log_id: 'l-mw-1', failure_code: 'MISSING_WALKTHROUGH_URL', command: 'project.qa.walkthrough' }),
      // Standard arg error codes
      makeLoopLog({ log_id: 'l-uc-1', failure_code: 'UNKNOWN_COMMAND', command: 'growth foo' }),
      makeLoopLog({ log_id: 'l-uf-1', failure_code: 'UNKNOWN_FLAG', command: 'growth.audit' }),
      makeLoopLog({ log_id: 'l-ia-1', failure_code: 'INVALID_ARGS', command: 'ticket.create' }),
      makeLoopLog({ log_id: 'l-ifv-1', failure_code: 'INVALID_FLAG_VALUE', command: 'ops.patrol.loops' }),
      makeLoopLog({ log_id: 'l-io-1', failure_code: 'INVALID_OPTION', command: 'app.verify' }),
      // Explicit args category / exit_code === 2 even with custom failure_code
      makeLoopLog({
        log_id: 'l-cat-args',
        failure_category: 'args' as unknown as 'tool_or_cli_error',
        failure_code: 'CUSTOM_BAD_INPUT',
        command: 'growth.diagnose',
      }),
      makeLoopLog({
        log_id: 'l-raw-cat-args',
        failure_category: 'tool_or_cli_error',
        category: 'args',
        failure_code: 'BAD_DATE_WINDOW',
        command: 'growth.diagnose',
      }),
      makeLoopLog({
        log_id: 'l-exit-2',
        failure_category: 'tool_or_cli_error',
        exit_code: 2,
        failure_code: 'MALFORMED_SELECTOR',
        command: 'project.qa.walkthrough',
      }),
      // Real platform/SDK bug MUST still route to sdk_bug_routes
      makeLoopLog({
        log_id: 'l-real-sdk',
        workflow_id: 'aisaaskit-loop-qa',
        failure_category: 'tool_or_cli_error',
        failure_code: 'D1_MIGRATION_BINDING_ERROR',
        command: 'app.verify',
      }),
      // Recurring >= 3x WITH explicit skill_id / schema_mismatch MUST still escalate
      ...[1, 2, 3].map((i) =>
        makeLoopLog({
          log_id: `l-drift-${i}`,
          failure_code: 'MISSING_CHANGE_ID',
          command: 'growth.change.verify',
          skill_id: 'aisaaskit-loop-growth',
          artifact_refs: ['doc_ref:aisaaskit-loop-growth/SKILL.md'],
        }),
      ),
    ]

    const routing = evalEngine.analyzeLoopLogsForRouting(logs as never)

    const routedCodes = routing.sdk_bug_routes.map((r) => r.failure_code).sort()
    expect(routedCodes).toEqual(['D1_MIGRATION_BINDING_ERROR', 'MISSING_CHANGE_ID'])

    const escalatedMissing = routing.sdk_bug_routes.find((r) => r.failure_code === 'MISSING_CHANGE_ID')!
    expect(escalatedMissing.source_log_ids).toEqual(['l-drift-1', 'l-drift-2', 'l-drift-3'])
    expect(escalatedMissing.ticket_id).toBeNull()
    expect(escalatedMissing.status).toBe('proposed_ticket_draft')

    const ignoredCodes = new Set(routing.ignored_user_input_errors.map((e) => e.failure_code))
    for (const expectedIgnored of [
      'MISSING_CHANGE_SUMMARY',
      'MISSING_CHANGE_ID',
      'MISSING_WALKTHROUGH_URL',
      'UNKNOWN_COMMAND',
      'UNKNOWN_FLAG',
      'INVALID_ARGS',
      'INVALID_FLAG_VALUE',
      'INVALID_OPTION',
      'CUSTOM_BAD_INPUT',
      'BAD_DATE_WINDOW',
      'MALFORMED_SELECTOR',
    ]) {
      expect(ignoredCodes.has(expectedIgnored), `expected ${expectedIgnored} in ignored_user_input_errors`).toBe(
        true,
      )
    }

    // End-to-end via patrol.evolve.propose against strict Dashboard mock
    const dir = makeTempDir()
    const mock = await startStrictMockDashboard({
      loopLogs: [
        makeLoopLog({ log_id: 'd-1', failure_code: 'MISSING_CHANGE_SUMMARY' }),
        makeLoopLog({ log_id: 'd-2', failure_code: 'MISSING_WALKTHROUGH_URL' }),
        makeLoopLog({ log_id: 'd-3', category: 'args', failure_code: 'BAD_FLAG_SYNTAX' }),
        makeLoopLog({ log_id: 'd-4', exit_code: 2, failure_code: 'UNSUPPORTED_FLAG_COMBO' }),
      ],
    })
    try {
      const res = await executePatrol('ops.patrol.evolve.propose', {
        cwd: dir,
        flags: {
          env: 'sandbox',
          app: 'hscodekit',
          url: mock.baseUrl,
          token: 'test-token',
          'state-dir': join(dir, 'state'),
        },
      })
      expect(res.sdk_bug_routes).toHaveLength(0)
      expect(res.ignored_user_input_errors).toHaveLength(4)
    } finally {
      await mock.close()
    }
  })

  it('TK-995f8caabc6b: resolves sdk_version dynamically (never hardcoded 0.2.3), sets coverage_ratio=0 when sample_count=0, falls back across Dashboard LoopLog scopes with sample_scope disclosure, mirrors snapshots globally, and supports positional compare args', async () => {
    // 1. Dynamic sdk_version resolution
    expect(resolveCurrentSdkVersion({ cliVersion: '0.2.15' })).toBe('0.2.15')
    expect(resolveCurrentSdkVersion({ explicit: '0.3.0', cliVersion: '0.2.15' })).toBe('0.3.0')

    setTempEnv('AISAAS_CLI_VERSION', '0.2.12')
    expect(resolveCurrentSdkVersion()).toBe('0.2.12')
    setTempEnv('AISAAS_CLI_VERSION', undefined)

    const detectedVersion = resolveCurrentSdkVersion()
    expect(detectedVersion).not.toBe('0.2.3')
    expect(detectedVersion.length).toBeGreaterThan(0)

    const monorepoDetected = resolveCurrentSdkVersion({ cwd: makeTempDir('sdk-ver-isolated-') })
    expect(monorepoDetected).toBe('0.7.11')

    // 1b. Resolves `@aisaaskit/cli` version when invoked via `npm i -g aisaaskit` root `bin.js`
    const npmNestedRoot = makeTempDir('sdk-ver-npm-nested-')
    const nestedBin = join(npmNestedRoot, 'node_modules', 'aisaaskit', 'bin.js')
    mkdirSync(join(npmNestedRoot, 'node_modules', 'aisaaskit', 'node_modules', '@aisaaskit', 'cli'), {
      recursive: true,
    })
    writeFileSync(nestedBin, '#!/usr/bin/env node\n', 'utf8')
    writeFileSync(
      join(
        npmNestedRoot,
        'node_modules',
        'aisaaskit',
        'node_modules',
        '@aisaaskit',
        'cli',
        'package.json',
      ),
      JSON.stringify({ name: '@aisaaskit/cli', version: '0.7.8' }),
      'utf8',
    )

    const npmHoistedRoot = makeTempDir('sdk-ver-npm-hoisted-')
    const hoistedBin = join(npmHoistedRoot, 'node_modules', 'aisaaskit', 'bin.js')
    mkdirSync(join(npmHoistedRoot, 'node_modules', 'aisaaskit'), { recursive: true })
    mkdirSync(join(npmHoistedRoot, 'node_modules', '@aisaaskit', 'cli'), { recursive: true })
    writeFileSync(hoistedBin, '#!/usr/bin/env node\n', 'utf8')
    writeFileSync(
      join(npmHoistedRoot, 'node_modules', '@aisaaskit', 'cli', 'package.json'),
      JSON.stringify({ name: '@aisaaskit/cli', version: '0.4.6' }),
      'utf8',
    )

    const prevArgv1 = process.argv[1]
    try {
      process.argv[1] = nestedBin
      expect(resolveCurrentSdkVersion({ cwd: makeTempDir('sdk-ver-iso-1-') })).toBe('0.7.8')
      process.argv[1] = hoistedBin
      expect(resolveCurrentSdkVersion({ cwd: makeTempDir('sdk-ver-iso-2-') })).toBe('0.4.6')
    } finally {
      process.argv[1] = prevArgv1!
    }

    // 2. Dashboard empty logs -> sample_count=0, coverage_ratio=0 (NEVER 1), sample_scope='empty'
    const homeDir = makeTempDir('aisaas-home-')
    setTempEnv('AISAAS_HOME_DIR', homeDir)
    const emptyMock = await startStrictMockDashboard({ loopLogs: [] })
    try {
      const emptyRes = await executePatrol('ops.patrol.eval.run', {
        cwd: makeTempDir(),
        cliVersion: '0.2.11',
        flags: {
          suite: 'patrol-gates',
          target: 'aisaaskit-loop-qa@1.0.0',
          app: 'hscodekit',
          env: 'sandbox',
          url: emptyMock.baseUrl,
          token: 'test-token',
        },
      })
      expect(emptyRes.sample_count).toBe(0)
      expect(emptyRes.sample_scope).toBe('empty')
      expect(emptyRes.snapshot.sample_count).toBe(0)
      expect(emptyRes.snapshot.coverage_ratio).toBe(0)
      expect(emptyRes.snapshot.sdk_version).toBe('0.2.11')
    } finally {
      await emptyMock.close()
    }

    // 3. Dashboard has CLI LoopLogs (workflow_id='cli:qa') for hscodekit & storevet, but 0 for workflow_id='aisaaskit-loop-qa'
    const fallbackMock = await startStrictMockDashboard({
      loopLogs: [
        ...[1, 2, 3, 4, 5, 6].map((i) =>
          makeLoopLog({
            log_id: `hk-${i}`,
            project_id: 'hscodekit',
            workflow_id: 'cli:qa',
            env: 'sandbox',
            phase: i % 2 === 0 ? 'verify' : 'act',
            ticket_id: `TK-HK-${Math.ceil(i / 2)}`,
            run_id: `run-hk-${Math.ceil(i / 2)}`,
            outcome: 'completed',
            verdict: 'passed',
            failure_category: null,
          }),
        ),
        ...[1, 2, 3].map((i) =>
          makeLoopLog({
            log_id: `sv-${i}`,
            project_id: 'storevet',
            workflow_id: 'cli:growth',
            env: 'sandbox',
            phase: 'detect',
            outcome: 'completed',
            verdict: 'passed',
            failure_category: null,
          }),
        ),
      ],
    })
    try {
      // 3a. Project fallback when workflow_id='aisaaskit-loop-qa' has 0 rows for hscodekit
      const projFallback = await executePatrol('ops.patrol.eval.run', {
        cwd: makeTempDir(),
        cliVersion: '0.2.11',
        flags: {
          suite: 'patrol-gates',
          target: 'aisaaskit-loop-qa@1.0.0',
          app: 'hscodekit',
          env: 'sandbox',
          url: fallbackMock.baseUrl,
          token: 'test-token',
        },
      })
      expect(projFallback.sample_count).toBe(6)
      expect(projFallback.sample_scope).toBe('project_fallback')
      expect(projFallback.snapshot.sample_count).toBe(6)
      expect(projFallback.snapshot.coverage_ratio).toBe(1)
      expect(projFallback.snapshot.sdk_version).toBe('0.2.11')

      // 3b. Env fallback when requested app has 0 rows in sandbox but env has 9 rows
      const envFallback = await executePatrol('ops.patrol.eval.run', {
        cwd: makeTempDir(),
        cliVersion: '0.2.11',
        flags: {
          suite: 'patrol-gates',
          target: 'aisaaskit-loop-qa@1.0.0',
          app: 'brandnewapp',
          env: 'sandbox',
          url: fallbackMock.baseUrl,
          token: 'test-token',
        },
      })
      expect(envFallback.sample_count).toBe(9)
      expect(envFallback.sample_scope).toBe('env_fallback')
      expect(envFallback.snapshot.coverage_ratio).toBe(1)
    } finally {
      await fallbackMock.close()
    }

    // 4. Snapshot dual storage (project .aisaas/state/evals + global <home>/.config/aisaas/state/evals)
    //    + cross-cwd lookup + positional `patrol.eval.compare <baseline_id> <candidate_id>`
    const projectDir = makeTempDir('aisaas-proj-hscodekit-')
    mkdirSync(join(projectDir, '.aisaas'), { recursive: true })
    const otherCwd = makeTempDir('aisaas-unrelated-cwd-')

    const baseFixture = join(projectDir, 'base.json')
    const candFixture = join(projectDir, 'cand.json')
    const baseDs = {
      confirmed_valid_deduped_findings: 8,
      adjudicated_deduped_findings: 10,
      total_deduped_findings: 10,
      seeded_defects: [
        { id: '1', severity: 'P0', detected: true },
        { id: '2', severity: 'P1', detected: false },
      ],
      triage_cases: [],
      confirmed_defects_started_fixing: 4,
      first_patch_independently_verified: 2,
      interrupted_or_pending_verify: 0,
      flaky_steps: 1,
      total_required_executed_steps: 10,
      recurred_same_root_cause: 0,
      completed_observation_findings: 0,
      total_incremental_attempt_cost_usd: 0.4,
      unique_independently_verified_fixes: 2,
      unknown_cost_attempts: 0,
      attempt_durations_ms: [500],
      sample_count: 10,
      base_commit: 'sha-v0211',
    }
    writeFileSync(baseFixture, JSON.stringify(baseDs), 'utf8')
    writeFileSync(
      candFixture,
      JSON.stringify({
        ...baseDs,
        seeded_defects: [
          { id: '1', severity: 'P0', detected: true },
          { id: '2', severity: 'P1', detected: true },
        ],
        first_patch_independently_verified: 4,
        unique_independently_verified_fixes: 4,
      }),
      'utf8',
    )

    const runBase = await executePatrol('ops.patrol.eval.run', {
      cwd: projectDir,
      cliVersion: '0.2.11',
      flags: {
        suite: 'patrol-gates',
        target: 'aisaaskit-loop-qa@1.0.0',
        fixture: baseFixture,
      },
    })
    const runCand = await executePatrol('ops.patrol.eval.run', {
      cwd: projectDir,
      cliVersion: '0.2.11',
      flags: {
        suite: 'patrol-gates',
        target: 'aisaaskit-loop-qa@1.1.0',
        fixture: candFixture,
      },
    })

    // Both project `.aisaas/state/evals/` and global `<home>/.config/aisaas/state/evals/` have the snapshots
    const projectSnapPath = join(projectDir, '.aisaas', 'state', 'evals', `${runBase.eval_run_id}.json`)
    const globalSnapPath = join(homeDir, '.config', 'aisaas', 'state', 'evals', `${runBase.eval_run_id}.json`)
    expect(existsSync(projectSnapPath)).toBe(true)
    expect(existsSync(globalSnapPath)).toBe(true)
    expect(runBase.snapshot.sdk_version).toBe('0.2.11')

    // From completely different cwd, `patrol.eval.report` and positional `patrol.eval.compare <id1> <id2>` find them
    const reportOtherCwd = await executePatrol('ops.patrol.eval.report', {
      cwd: otherCwd,
      positionals: [runBase.eval_run_id],
      flags: {},
    })
    expect(reportOtherCwd.source).toBe('local_eval_store')
    expect(reportOtherCwd.eval_run_id).toBe(runBase.eval_run_id)

    const comparePositional = await executePatrol('ops.patrol.eval.compare', {
      cwd: otherCwd,
      positionals: [runBase.eval_run_id, runCand.eval_run_id],
      flags: {},
    })
    expect(comparePositional.verdict).toBe('improved')
    expect(comparePositional.promotable).toBe(true)

    // Even if global mirror is deleted, `--app hscodekit` resolves project dir via apps.json
    rmSync(globalSnapPath, { force: true })
    mkdirSync(join(homeDir, '.config', 'aisaas'), { recursive: true })
    writeFileSync(
      join(homeDir, '.config', 'aisaas', 'apps.json'),
      JSON.stringify({
        schema_version: 1,
        apps: {
          hscodekit: { app_id: 'hscodekit', local_dir: projectDir },
        },
      }),
      'utf8',
    )
    const reportViaAppFlag = await executePatrol('ops.patrol.eval.report', {
      cwd: otherCwd,
      positionals: [runBase.eval_run_id],
      flags: { app: 'hscodekit' },
    })
    expect(reportViaAppFlag.source).toBe('local_eval_store')
    expect(reportViaAppFlag.eval_run_id).toBe(runBase.eval_run_id)
  })

  it('TK-1c87ddbcb880: patrol.evolve.test discloses proposal_status and attaches warning + notices when re-testing terminal proposals (rolled_back, promoted, rejected, archived)', async () => {
    const dir = makeTempDir()
    const stateDir = join(dir, 'state')
    const loopLogsFile = join(dir, 'skill-gap.json')
    writeFileSync(
      loopLogsFile,
      JSON.stringify([
        makeLoopLog({
          log_id: 'll-gap-1',
          workflow_id: 'aisaaskit-loop-qa',
          skill_id: 'aisaaskit-project-walkthrough',
          failure_category: 'skill_gap',
          failure_code: 'missed_hydration_error',
        }),
      ]),
      'utf8',
    )

    // 1. Propose -> test while pending (no terminal warning)
    const proposed = await executePatrol('ops.patrol.evolve.propose', {
      cwd: dir,
      flags: {
        workflow: 'aisaaskit-loop-qa',
        skill: 'aisaaskit-project-walkthrough',
        env: 'local',
        file: loopLogsFile,
        'state-dir': stateDir,
      },
    })
    const proposalId = proposed.proposal_id as string

    const pendingTest = await executePatrol('ops.patrol.evolve.test', {
      cwd: dir,
      flags: { id: proposalId, suite: 'patrol-gates', 'state-dir': stateDir },
    })
    expect(pendingTest.proposal_status).toBe('pending')
    expect(pendingTest.notices).toEqual([])
    expect(pendingTest.warning).toBeUndefined()

    // 2. Promote -> rollback -> re-test MUST disclose proposal_status='rolled_back' + warning + notices
    const comparisonFile = join(dir, 'passing-comparison.json')
    writeFileSync(
      comparisonFile,
      JSON.stringify({ verdict: 'improved', promotable: true, reasons: [] }),
      'utf8',
    )
    setTempEnv('AISAAS_APPROVAL_SIGNING_SECRET', 'test-l4-a4-signing-secret-2026')
    const signedToken = signHumanApprovalToken({
      proposalId,
      secret: 'test-l4-a4-signing-secret-2026',
      approver: 'maintainer@aisaaskit.app',
    })
    const promoted = await executePatrol('ops.patrol.evolve.promote', {
      cwd: dir,
      flags: {
        id: proposalId,
        'approval-token': signedToken,
        comparison: comparisonFile,
        env: 'local',
        'state-dir': stateDir,
      },
    })
    expect(promoted.promoted).toBe(true)

    const promotedRetest = await executePatrol('ops.patrol.evolve.test', {
      cwd: dir,
      flags: { id: proposalId, suite: 'patrol-gates', 'state-dir': stateDir },
    })
    expect(promotedRetest.proposal_status).toBe('promoted')
    expect(promotedRetest.terminal_proposal).toBe(true)
    expect(typeof promotedRetest.warning).toBe('string')
    expect(promotedRetest.warning).toContain('promoted')
    expect(promotedRetest.notices).toEqual([promotedRetest.warning])

    await executePatrol('ops.patrol.evolve.rollback', {
      cwd: dir,
      flags: {
        workflow: 'aisaaskit-loop-qa',
        'to-version': '1.0.0',
        'to-digest': 'sha256:0123456789abcdef01234567',
        env: 'local',
        'state-dir': stateDir,
      },
    })

    const rolledBackRetest = await executePatrol('ops.patrol.evolve.test', {
      cwd: dir,
      flags: { id: proposalId, suite: 'patrol-gates', 'state-dir': stateDir },
    })
    expect(rolledBackRetest.proposal_status).toBe('rolled_back')
    expect(rolledBackRetest.terminal_proposal).toBe(true)
    expect(rolledBackRetest.warning).toContain('rolled_back')
    expect(rolledBackRetest.notices).toEqual([rolledBackRetest.warning])

    // Persisted proposal status remains rolled_back after re-testing
    const stored = JSON.parse(readFileSync(join(stateDir, 'evolution-proposals.json'), 'utf8'))
    const storedItem = stored.find((p: { proposal_id: string }) => p.proposal_id === proposalId)
    expect(storedItem.status).toBe('rolled_back')

    // 3. Unknown ad-hoc proposal discloses proposal_status='unknown' with PROPOSAL_NOT_FOUND string notice (distinguished from terminal proposals)
    const unknownTest = await executePatrol('ops.patrol.evolve.test', {
      cwd: dir,
      flags: { id: 'evp-does-not-exist', suite: 'patrol-gates', 'state-dir': stateDir },
    })
    expect(unknownTest.proposal_status).toBe('unknown')
    expect(unknownTest.terminal_proposal).toBeUndefined()
    expect(unknownTest.warning).toBeUndefined()
    expect(unknownTest.notices).toEqual([
      'PROPOSAL_NOT_FOUND: Proposal "evp-does-not-exist" was not found in target env "local"; proposal_status is "unknown".',
    ])

    // 4. Remote Dashboard lookup discloses terminal status ('rejected' / 'archived') and PROPOSAL_NOT_FOUND for missing remote IDs
    const mock = await startStrictMockDashboard({
      evolutionProposals: [
        {
          proposal_id: 'evp-remote-rejected',
          status: 'rejected',
          target_workflow: 'aisaaskit-loop-qa',
          touched_paths: ['skills/aisaaskit-project-walkthrough/SKILL.md'],
        },
        {
          proposal_id: 'evp-remote-archived',
          status: 'archived',
          target_workflow: 'aisaaskit-loop-qa',
          touched_paths: ['skills/aisaaskit-project-walkthrough/SKILL.md'],
        },
      ],
    })
    try {
      const rejRes = await executePatrol('ops.patrol.evolve.test', {
        cwd: dir,
        flags: {
          id: 'evp-remote-rejected',
          suite: 'patrol-gates',
          env: 'sandbox',
          url: mock.baseUrl,
          token: 'test-token',
          'state-dir': stateDir,
        },
      })
      expect(rejRes.proposal_status).toBe('rejected')
      expect(rejRes.terminal_proposal).toBe(true)
      expect(rejRes.warning).toContain('rejected')
      expect(rejRes.notices).toHaveLength(1)

      const archRes = await executePatrol('ops.patrol.evolve.test', {
        cwd: dir,
        flags: {
          id: 'evp-remote-archived',
          suite: 'patrol-gates',
          env: 'sandbox',
          url: mock.baseUrl,
          token: 'test-token',
          'state-dir': stateDir,
        },
      })
      expect(archRes.proposal_status).toBe('archived')
      expect(archRes.terminal_proposal).toBe(true)
      expect(archRes.warning).toContain('archived')
      expect(archRes.notices).toHaveLength(1)

      const missingRemoteRes = await executePatrol('ops.patrol.evolve.test', {
        cwd: dir,
        flags: {
          id: 'evp-missing-remote',
          suite: 'patrol-gates',
          env: 'sandbox',
          url: mock.baseUrl,
          token: 'test-token',
          'state-dir': stateDir,
        },
      })
      expect(missingRemoteRes.proposal_status).toBe('unknown')
      expect(missingRemoteRes.terminal_proposal).toBeUndefined()
      expect(missingRemoteRes.warning).toBeUndefined()
      expect(missingRemoteRes.notices).toEqual([
        'PROPOSAL_NOT_FOUND: Proposal "evp-missing-remote" was not found in target env "sandbox"; proposal_status is "unknown".',
      ])
    } finally {
      await mock.close()
    }
  })

  it('[P0-7] evolve promote & rollback preserve YAML aisaas.lock project fields (cli_version, sdk_version, project_id, template) in YAML format and reject truly corrupted lock files', async () => {
    const dir = makeTempDir('aisaas-yaml-lock-')
    const stateDir = join(dir, 'state')
    const lockPath = join(dir, 'aisaas.lock')
    const initialYamlLock = [
      'cli_version: 0.6.1',
      'sdk_version: 0.6.1',
      'project_id: demo',
      'template: tool-first',
      '',
    ].join('\n')
    writeFileSync(lockPath, initialYamlLock, 'utf8')

    // Seed a replay-tested promotable proposal in stateDir
    const proposalsFile = join(stateDir, 'evolution-proposals.json')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(
      proposalsFile,
      JSON.stringify(
        [
          {
            proposal_id: 'evp-yaml-lock-1',
            status: 'replay_passed',
            verdict: 'improved',
            promotable: true,
            target_skill: 'aisaaskit-dev',
            target_workflow: 'aisaaskit-loop-qa',
            touched_paths: ['skills/aisaaskit-dev/SKILL.md'],
            env: 'local',
          },
        ],
        null,
        2,
      ),
      'utf8',
    )

    setTempEnv('AISAAS_APPROVAL_SIGNING_SECRET', 'yaml-lock-a4-signing-secret-2026')
    const signedToken = signHumanApprovalToken({
      proposalId: 'evp-yaml-lock-1',
      secret: 'yaml-lock-a4-signing-secret-2026',
      approver: 'maintainer@aisaaskit.app',
    })

    const promoted = await executePatrol('ops.patrol.evolve.promote', {
      cwd: dir,
      flags: {
        id: 'evp-yaml-lock-1',
        'approval-token': signedToken,
        env: 'local',
        'touched-paths': 'skills/aisaaskit-dev/SKILL.md',
        'lock-file': lockPath,
        'state-dir': stateDir,
      },
    })
    expect(promoted.promoted).toBe(true)

    const rawAfterPromote = readFileSync(lockPath, 'utf8')
    // Must stay valid YAML (NOT overwritten as JSON object!)
    expect(rawAfterPromote.trim().startsWith('{')).toBe(false)
    const parsedAfterPromote = parseYaml(rawAfterPromote) as Record<string, unknown>
    expect(parsedAfterPromote.cli_version).toBe('0.6.1')
    expect(parsedAfterPromote.sdk_version).toBe('0.6.1')
    expect(parsedAfterPromote.project_id).toBe('demo')
    expect(parsedAfterPromote.template).toBe('tool-first')
    const skillsAfterPromote = parsedAfterPromote.skills as Record<
      string,
      { proposal_id: string; version: string; digest: string }
    >
    expect(skillsAfterPromote['aisaaskit-dev']?.proposal_id).toBe('evp-yaml-lock-1')
    expect(skillsAfterPromote['aisaaskit-dev']?.digest).toMatch(/^sha256:/)

    // Now execute evolve rollback on the same YAML aisaas.lock
    const rolledBack = await executePatrol('ops.patrol.evolve.rollback', {
      cwd: dir,
      flags: {
        workflow: 'aisaaskit-dev',
        'to-version': '1.0.0',
        'to-digest': 'sha256:aaaaaaaaaaaaaaaaaaaaaaaa',
        env: 'local',
        'lock-file': lockPath,
        'state-dir': stateDir,
      },
    })
    expect(rolledBack.rolled_back).toBe(true)

    const rawAfterRollback = readFileSync(lockPath, 'utf8')
    expect(rawAfterRollback.trim().startsWith('{')).toBe(false)
    const parsedAfterRollback = parseYaml(rawAfterRollback) as Record<string, unknown>
    expect(parsedAfterRollback.cli_version).toBe('0.6.1')
    expect(parsedAfterRollback.sdk_version).toBe('0.6.1')
    expect(parsedAfterRollback.project_id).toBe('demo')
    expect(parsedAfterRollback.template).toBe('tool-first')
    const skillsAfterRollback = parsedAfterRollback.skills as Record<
      string,
      { version: string; rolled_back_from: string }
    >
    expect(skillsAfterRollback['aisaaskit-dev']?.version).toBe('1.0.0')
    expect(skillsAfterRollback['aisaaskit-dev']?.rolled_back_from).toContain('1.0.0+promo-')

    // Truly corrupted lock file (neither valid JSON nor valid YAML mapping) must throw instead of silently wiping
    const corruptedLockPath = join(dir, 'corrupted-aisaas.lock')
    const garbageContent = '<<<corrupted: [unclosed\n'
    writeFileSync(corruptedLockPath, garbageContent, 'utf8')
    await expect(
      executePatrol('ops.patrol.evolve.rollback', {
        cwd: dir,
        flags: {
          workflow: 'aisaaskit-loop-qa',
          'to-version': '1.0.0',
          env: 'local',
          'lock-file': corruptedLockPath,
          'state-dir': stateDir,
        },
      }),
    ).rejects.toThrow(/Corrupted aisaas\.lock/)
    expect(readFileSync(corruptedLockPath, 'utf8')).toBe(garbageContent)
  })
})
