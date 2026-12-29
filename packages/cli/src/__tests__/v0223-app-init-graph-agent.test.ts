import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES, GraphDiffSchema } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { summarizeLogFailures } from '../services/project/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

describe('v0.2.23 P0/P1: app init --minimal, app graph diff baseline modes, agent wildcard routing check, app logs --failures', () => {
  describe('1. app init --minimal (tool-first)', () => {
    it('scaffolds a lean Worker + Astro SSR project without demo commerce/workspace/database boilerplate, typechecks cleanly, and passes app verify', async () => {
      const root = makeTempDir('aisaas-v0223-minimal-')
      const appDir = join(root, 'my-docs')

      // Dry-run preview records minimal: true without writing files
      const dryRes = await runCli([
        'project',
        'init',
        'my-docs',
        '--template',
        'tool-first',
        '--minimal',
        '--dir',
        appDir,
        '--dry-run',
        '--json',
      ])
      expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
      const dryEnv = CliEnvelopeSchema.parse(JSON.parse(dryRes.stdout))
      expect((dryEnv.data as { minimal?: boolean }).minimal).toBe(true)
      expect(existsSync(appDir)).toBe(false)

      // Actual minimal init
      const initRes = await runCli([
        'project',
        'init',
        'my-docs',
        '--template',
        'tool-first',
        '--minimal',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)
      const initEnv = CliEnvelopeSchema.parse(JSON.parse(initRes.stdout))
      const initData = initEnv.data as {
        project_id: string
        template: string
        minimal?: boolean
        files: string[]
      }
      expect(initData.project_id).toBe('my-docs')
      expect(initData.template).toBe('tool-first')
      expect(initData.minimal).toBe(true)

      // Demo commerce/billing/workspace/jobs/database boilerplate is stripped
      const strippedPaths = [
        'database',
        'server/commerce.ts',
        'server/workspace.ts',
        'server/jobs',
        'server/services',
        'server/actions',
        'server/kit.ts',
        'shared/schemas.ts',
        'public/js',
        'web/src/pages/BillingPage.tsx',
        'web/src/pages/PricingPage.tsx',
        'web/src/pages/LoginPage.tsx',
        'web/src/pages/AccountPage.tsx',
        'web/src/components/Workspace.tsx',
        'web/src/components/ToolWorkbench.tsx',
        'web/src/lib/tracker.ts',
        'tests/commerce.test.mjs',
        'tests/business.mjs',
      ]
      for (const rel of strippedPaths) {
        expect(existsSync(join(appDir, rel)), `Expected ${rel} to be stripped`).toBe(false)
      }

      // Lean server/index.ts has health, security headers, ASSETS fallback, zero commerce/workspace/D1 imports
      const serverIndex = readFileSync(join(appDir, 'server', 'index.ts'), 'utf8')
      expect(serverIndex).toContain("'/api/health'")
      expect(serverIndex).toContain('X-Content-Type-Options')
      expect(serverIndex).toContain('c.env?.ASSETS')
      expect(serverIndex).not.toContain('commerce')
      expect(serverIndex).not.toContain('workspace')
      expect(serverIndex).not.toContain('analyzeTool')
      expect(serverIndex).not.toContain('DB:')

      // wrangler.jsonc has zero D1/R2/Paddle bindings
      const wranglerRaw = readFileSync(join(appDir, 'wrangler.jsonc'), 'utf8')
      expect(wranglerRaw).not.toContain('d1_databases')
      expect(wranglerRaw).not.toContain('r2_buckets')
      expect(wranglerRaw).not.toContain('PADDLE_ENV')

      // Passes `aisaas project verify --json` out of the box
      const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
      const verifyEnv = CliEnvelopeSchema.parse(JSON.parse(verifyRes.stdout))
      const verifyData = verifyEnv.data as {
        passed: boolean
        failed_count: number
        checks: Array<{ id: string; passed: boolean }>
      }
      expect(verifyData.passed).toBe(true)
      expect(verifyData.failed_count).toBe(0)

      // Typechecks cleanly via tsc --noEmit across server/index.ts, shared/tracking.ts, tests/tool.test.ts, aisaas.config.ts
      const repoRoot = resolve(process.cwd(), '../..')
      const tscBin = resolve(repoRoot, 'node_modules', '.bin', 'tsc')
      if (existsSync(tscBin)) {
        const honoStubDts = join(appDir, '__hono-stub.d.ts')
        writeFileSync(
          honoStubDts,
          `declare module 'hono' {
  export interface Context<E extends { Bindings?: object } = {}> {
    env: E['Bindings']
    req: { url: string; method: string; raw: Request }
    res: Response
    header(name: string, value: string): void
    redirect(location: string, status?: number): Response
    text(text: string, status?: number, headers?: Record<string, string>): Response
    json(data: unknown, status?: number): Response
  }
  export class Hono<E extends { Bindings?: object } = {}> {
    use(path: string, handler: (c: Context<E>, next: () => Promise<void>) => Promise<void | Response>): void
    get(path: string, handler: (c: Context<E>) => Response | Promise<Response>): void
    all(path: string, handler: (c: Context<E>) => Response | Promise<Response>): void
    request(input: RequestInfo | URL, requestInit?: RequestInit): Promise<Response>
  }
}
`,
          'utf8',
        )
        const tsCheckConfig = join(appDir, 'tsconfig.typecheck.json')
        writeFileSync(
          tsCheckConfig,
          JSON.stringify(
            {
              extends: './tsconfig.json',
              compilerOptions: {
                noEmit: true,
                types: [],
                paths: {
                  zod: [resolve(repoRoot, 'packages/cli/node_modules/zod'), resolve(repoRoot, 'node_modules/zod')],
                  vitest: [resolve(repoRoot, 'node_modules/vitest')],
                  '@aisaaskit/kit/seo': [resolve(repoRoot, 'packages/kit/dist/seo.d.ts')],
                },
              },
              include: [
                '__hono-stub.d.ts',
                'server/**/*.ts',
                'shared/**/*.ts',
                'tests/**/*.ts',
                'aisaas.config.ts',
              ],
            },
            null,
            2,
          ),
          'utf8',
        )
        symlinkSync(resolve(repoRoot, 'node_modules'), join(appDir, 'node_modules'))
        const tscRes = spawnSync(tscBin, ['-p', tsCheckConfig, '--noEmit'], {
          cwd: appDir,
          encoding: 'utf8',
        })
        expect(tscRes.status, `tsc failed:\n${tscRes.stdout}\n${tscRes.stderr}`).toBe(0)
        rmSync(honoStubDts, { force: true })
        rmSync(tsCheckConfig, { force: true })
        rmSync(join(appDir, 'node_modules'), { force: true })
      }
    })
  })

  describe('2. app graph diff 0-arg, 1-arg, and 2-arg modes', () => {
    it('supports 0-arg auto baseline, 1-arg baseline vs current, 2-arg explicit diff, and returns MISSING_BASELINE_GRAPH hint when no baseline exists', async () => {
      const root = makeTempDir('aisaas-v0223-graph-diff-')
      const appDir = join(root, 'graph-demo')

      const initRes = await runCli([
        'project',
        'init',
        'Graph Demo',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      // 0-arg when no baseline exists -> MISSING_BASELINE_GRAPH with actionable hint
      rmSync(join(appDir, '.aisaas', 'graph.json'), { force: true })
      const missingRes = await runCli(['project', 'graph', 'diff', '--dir', appDir, '--json'])
      expect(missingRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      const missingJson = JSON.parse(missingRes.stdout) as {
        ok: boolean
        error: { code: string; hint: string }
      }
      expect(missingJson.ok).toBe(false)
      expect(missingJson.error.code).toBe('MISSING_BASELINE_GRAPH')
      expect(missingJson.error.hint).toContain(
        'aisaaskit project graph export --out .aisaas/app-graph.json',
      )

      // Export baseline to .aisaas/app-graph.json
      const baselinePath = join(appDir, '.aisaas', 'app-graph.json')
      const expBase = await runCli([
        'project',
        'graph',
        'export',
        '--dir',
        appDir,
        '--out',
        baselinePath,
        '--json',
      ])
      expect(expBase.exitCode).toBe(EXIT_CODES.OK)

      // 0-arg on unchanged workspace passes cleanly
      const zeroClean = await runCli(['project', 'graph', 'diff', '--dir', appDir, '--json'])
      expect(zeroClean.exitCode).toBe(EXIT_CODES.OK)
      const zeroCleanData = JSON.parse(zeroClean.stdout).data as {
        has_breaking: boolean
        diff_mode: string
        baseline_source: string
      }
      expect(zeroCleanData.has_breaking).toBe(false)
      expect(zeroCleanData.diff_mode).toBe('auto_baseline_vs_current')
      expect(zeroCleanData.baseline_source).toBe('.aisaas/app-graph.json')

      // Mutate workspace by removing funnel-referenced `tool_generated` event
      const trackingPath = join(appDir, 'shared', 'tracking.ts')
      const origTracking = readFileSync(trackingPath, 'utf8')
      writeFileSync(
        trackingPath,
        origTracking.replace(/\s*tool_generated:\s*\{[\s\S]*?destinations:\s*\[[^\]]*\],\s*\},/, ''),
        'utf8',
      )

      // 0-arg auto-baseline detects breaking removal against fresh current workspace
      const zeroBreaking = await runCli(['project', 'graph', 'diff', '--dir', appDir, '--json'])
      expect(zeroBreaking.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const zeroBreakingEnv = JSON.parse(zeroBreaking.stdout)
      const zeroDiff = GraphDiffSchema.parse(zeroBreakingEnv.data)
      expect(zeroDiff.has_breaking).toBe(true)
      expect(zeroDiff.affected_node_ids).toContain('tracking_event:tool_generated')

      // Also verify .aisaas/state/graphs/ takes precedence in 0-arg mode
      const stateGraphsDir = join(appDir, '.aisaas', 'state', 'graphs')
      mkdirSync(stateGraphsDir, { recursive: true })
      const stateSnapPath = join(stateGraphsDir, '2026-12-22T12-00-00Z.json')
      writeFileSync(stateSnapPath, readFileSync(baselinePath, 'utf8'), 'utf8')
      const zeroStateSnap = await runCli(['project', 'graph', 'diff', '--dir', appDir, '--json'])
      expect(zeroStateSnap.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect((JSON.parse(zeroStateSnap.stdout).data as { baseline_source: string }).baseline_source).toBe(
        '.aisaas/state/graphs/2026-12-22T12-00-00Z.json',
      )

      // 1-arg positional mode (<baseline> vs freshly compiled current workspace)
      const oneArgPos = await runCli(['project', 'graph', 'diff', baselinePath, '--dir', appDir, '--json'])
      expect(oneArgPos.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const oneArgPosData = JSON.parse(oneArgPos.stdout).data as {
        has_breaking: boolean
        diff_mode: string
      }
      expect(oneArgPosData.has_breaking).toBe(true)
      expect(oneArgPosData.diff_mode).toBe('baseline_vs_current')

      // 1-arg flag mode (--from <baseline> without --to)
      const oneArgFlag = await runCli([
        'project',
        'graph',
        'diff',
        '--from',
        baselinePath,
        '--dir',
        appDir,
        '--json',
      ])
      expect(oneArgFlag.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      expect((JSON.parse(oneArgFlag.stdout).data as { diff_mode: string }).diff_mode).toBe(
        'baseline_vs_current',
      )

      // 2-arg mode (--from <A> --to <B> and positional <A> <B>) remains intact
      const headPath = join(root, 'head-graph.json')
      const expHead = await runCli([
        'project',
        'graph',
        'export',
        '--dir',
        appDir,
        '--out',
        headPath,
        '--json',
      ])
      expect(expHead.exitCode).toBe(EXIT_CODES.OK)

      const twoArgFlag = await runCli([
        'project',
        'graph',
        'diff',
        '--from',
        baselinePath,
        '--to',
        headPath,
        '--json',
      ])
      expect(twoArgFlag.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const twoArgData = GraphDiffSchema.parse(JSON.parse(twoArgFlag.stdout).data)
      expect(twoArgData.has_breaking).toBe(true)
      expect((JSON.parse(twoArgFlag.stdout).data as { diff_mode: string }).diff_mode).toBe('explicit')
    })
  })

  describe('3. app verify agent wildcard /api/agent/* delegation check & scaffold', () => {
    it('scaffolds wildcard /api/agent/* fallback, warns on manual non-wildcard server/agent.ts missing /runs/, and passes cleanly when wildcard delegation is used', async () => {
      const root = makeTempDir('aisaas-v0223-agent-wildcard-')
      const appDir = join(root, 'agent-wildcard-app')

      const initRes = await runCli([
        'project',
        'init',
        'Agent Wildcard',
        '--template',
        'tool-first',
        '--dir',
        appDir,
        '--json',
      ])
      expect(initRes.exitCode).toBe(EXIT_CODES.OK)

      const addRes = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)

      // Fresh scaffold includes wildcard app.all('/api/agent/*', ...) delegation
      const agentPath = join(appDir, 'server', 'agent.ts')
      const scaffoldedAgentSrc = readFileSync(agentPath, 'utf8')
      expect(scaffoldedAgentSrc).toContain("app.all('/api/agent/*'")
      expect(scaffoldedAgentSrc).toContain('handlers.handleRequest(c.req.raw)')

      // app verify passes cleanly with zero agent_wildcard_routing warnings
      const verifyClean = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(verifyClean.exitCode).toBe(EXIT_CODES.OK)
      const cleanEnv = JSON.parse(verifyClean.stdout) as {
        notices: string[]
        data: {
          passed: boolean
          checks: Array<{ id: string; passed: boolean; details?: Record<string, unknown> }>
        }
      }
      expect(cleanEnv.data.passed).toBe(true)
      const cleanAgentCap = cleanEnv.data.checks.find((c) => c.id === 'capability.agent')
      expect(cleanAgentCap?.passed).toBe(true)
      expect(cleanAgentCap?.details?.wildcard_routing).toBe(true)
      expect(cleanAgentCap?.details?.warnings).toBeUndefined()
      const cleanRoutingCheck = cleanEnv.data.checks.find((c) => c.id === 'agent.wildcard_routing')
      expect(cleanRoutingCheck?.passed).toBe(true)
      expect(cleanRoutingCheck?.details?.warning).toBeNull()
      expect(cleanEnv.notices.some((n) => n.includes('agent_wildcard_routing'))).toBe(false)

      // Replace registerAgentRoutes with manual /chat + /approve ONLY (no /api/agent/* wildcard, no /runs/)
      const manualOnlyAgentSrc = scaffoldedAgentSrc.replace(
        /export function registerAgentRoutes[\s\S]*$/,
        `export function registerAgentRoutes<E extends { Bindings?: object }>(
  app: Hono<E>,
  options?: RegisterAgentRoutesOptions,
): void {
  app.post('/api/agent/chat', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
    })
    return handlers.handleChat(c.req.raw)
  })
  app.post('/api/agent/approve', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
    })
    return handlers.handleApprove(c.req.raw)
  })
}
`,
      )
      writeFileSync(agentPath, manualOnlyAgentSrc, 'utf8')

      const verifyManual = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(verifyManual.exitCode).toBe(EXIT_CODES.OK) // non-breaking warning
      const manualEnv = JSON.parse(verifyManual.stdout) as {
        notices: string[]
        data: {
          passed: boolean
          checks: Array<{ id: string; passed: boolean; message: string; details?: Record<string, unknown> }>
        }
      }
      expect(manualEnv.data.passed).toBe(true)
      const manualAgentCap = manualEnv.data.checks.find((c) => c.id === 'capability.agent')
      expect(manualAgentCap?.details?.wildcard_routing).toBe(false)
      expect(manualAgentCap?.details?.has_runs_routes).toBe(false)
      expect(
        (manualAgentCap?.details?.warnings as string[] | undefined)?.some((w) =>
          w.includes('agent_wildcard_routing') && w.includes("app.all('/api/agent/*'"),
        ),
      ).toBe(true)
      const manualRoutingCheck = manualEnv.data.checks.find((c) => c.id === 'agent.wildcard_routing')
      expect(manualRoutingCheck?.passed).toBe(true)
      expect(String(manualRoutingCheck?.details?.warning ?? '')).toContain('agent_wildcard_routing')
      expect(manualEnv.notices.some((n) => n.includes('agent_wildcard_routing'))).toBe(true)

      // Pure wildcard delegation passes cleanly without warnings
      const pureWildcardSrc = scaffoldedAgentSrc.replace(
        /export function registerAgentRoutes[\s\S]*$/,
        `export function registerAgentRoutes<E extends { Bindings?: object }>(
  app: Hono<E>,
  options?: RegisterAgentRoutesOptions,
): void {
  app.all('/api/agent/*', async (c) => {
    const env = (c.env ?? {}) as unknown as AgentEnvBindings
    const handlers = await createRequestAgentHandlers(env, c.req.raw, getSafeExecutionCtx(c), {
      context: c,
      getSession: options?.getSession,
    })
    return handlers.handleRequest(c.req.raw)
  })
}
`,
      )
      writeFileSync(agentPath, pureWildcardSrc, 'utf8')
      const verifyPureWildcard = await runCli(['project', 'verify', '--dir', appDir, '--json'])
      expect(verifyPureWildcard.exitCode).toBe(EXIT_CODES.OK)
      const pureEnv = JSON.parse(verifyPureWildcard.stdout) as {
        notices: string[]
        data: {
          passed: boolean
          checks: Array<{ id: string; passed: boolean; details?: Record<string, unknown> }>
        }
      }
      expect(pureEnv.data.passed).toBe(true)
      const pureCap = pureEnv.data.checks.find((c) => c.id === 'capability.agent')
      expect(pureCap?.details?.wildcard_routing).toBe(true)
      expect(pureCap?.details?.warnings).toBeUndefined()
      expect(pureEnv.notices.some((n) => n.includes('agent_wildcard_routing'))).toBe(false)
    })
  })

  describe('4. app logs --failures normalization (remote LoopLogs + local logs.jsonl)', () => {
    it('normalizes both remote Control Plane LoopLogs and local logs.jsonl into unified failure_summary', async () => {
      // 1. Direct unit test of mixed remote + local schemas
      const mixedSummary = summarizeLogFailures([
        // Remote LoopLogs format
        {
          command: 'deploy.push',
          outcome: 'failed',
          failure_code: 'MISSING_DEPLOY_PLAN',
          created_at: '2026-12-22T10:00:00Z',
          duration_ms: 420,
          reason: 'Missing plan ID',
        },
        {
          command: 'deploy.push',
          outcome: 'succeeded',
          created_at: '2026-12-22T10:05:00Z',
          duration_ms: 1200,
        },
        // Local logs.jsonl format
        {
          command_id: 'deploy.push',
          exit_code: 2,
          code: 'MISSING_DEPLOY_PLAN',
          timestamp: '2026-12-22T11:00:00Z',
          duration_ms: 600,
          message: 'Pass --plan latest',
        },
        {
          command_id: 'qa.walkthrough',
          exit_code: 7,
          code: 'WALKTHROUGH_FAILED',
          timestamp: '2026-12-22T11:10:00Z',
          duration_ms: 3500,
          message: 'Console error on /',
        },
        {
          command_id: 'project.verify',
          exit_code: 0,
          timestamp: '2026-12-22T11:12:00Z',
          duration_ms: 150,
        },
      ])

      expect(mixedSummary.failure_summary.total_entries).toBe(5)
      expect(mixedSummary.failure_summary.total_failures).toBe(3)
      expect(mixedSummary.entries).toHaveLength(3)
      expect(mixedSummary.failure_summary.by_code).toEqual([
        {
          command: 'deploy.push',
          code: 'MISSING_DEPLOY_PLAN',
          count: 2,
          last_seen: '2026-12-22T11:00:00Z',
          sample_message: 'Missing plan ID',
        },
        {
          command: 'qa.walkthrough',
          code: 'WALKTHROUGH_FAILED',
          count: 1,
          last_seen: '2026-12-22T11:10:00Z',
          sample_message: 'Console error on /',
        },
      ])
      expect(mixedSummary.failure_summary.slowest_commands).toEqual([
        { command: 'qa.walkthrough', count: 1, p50_ms: 3500, max_ms: 3500 },
        { command: 'deploy.push', count: 3, p50_ms: 600, max_ms: 1200 },
        { command: 'project.verify', count: 1, p50_ms: 150, max_ms: 150 },
      ])

      // 2. CLI local logs.jsonl execution (`aisaas project logs --failures --file ... --json`)
      const workDir = makeTempDir('aisaas-v0223-logs-failures-')
      const logFile = join(workDir, 'logs.jsonl')
      writeFileSync(
        logFile,
        [
          JSON.stringify({
            command_id: 'deploy.plan',
            exit_code: 0,
            timestamp: '2026-12-22T09:00:00Z',
            duration_ms: 300,
          }),
          JSON.stringify({
            command_id: 'deploy.push',
            exit_code: 2,
            code: 'NO_GIT_HEAD',
            timestamp: '2026-12-22T09:05:00Z',
            duration_ms: 850,
            message: 'Repository has no commits',
          }),
        ].join('\n') + '\n',
        'utf8',
      )

      const localCli = await runCli(['project', 'logs', '--file', logFile, '--failures', '--json'])
      expect(localCli.exitCode).toBe(EXIT_CODES.OK)
      const localData = JSON.parse(localCli.stdout).data as {
        source: string
        count: number
        entries: Array<{ command: string; code: string }>
        failure_summary: {
          total_entries: number
          total_failures: number
          by_code: Array<{ command: string; code: string; count: number; last_seen: string; sample_message: string }>
          slowest_commands: Array<{ command: string; count: number; p50_ms: number; max_ms: number }>
        }
      }
      expect(localData.source).toBe('local_state')
      expect(localData.count).toBe(1)
      expect(localData.entries[0]?.command).toBe('deploy.push')
      expect(localData.entries[0]?.code).toBe('NO_GIT_HEAD')
      expect(localData.failure_summary).toEqual({
        total_entries: 2,
        total_failures: 1,
        by_code: [
          {
            command: 'deploy.push',
            code: 'NO_GIT_HEAD',
            count: 1,
            last_seen: '2026-12-22T09:05:00Z',
            sample_message: 'Repository has no commits',
          },
        ],
        slowest_commands: [
          { command: 'deploy.push', count: 1, p50_ms: 850, max_ms: 850 },
          { command: 'deploy.plan', count: 1, p50_ms: 300, max_ms: 300 },
        ],
      })

      // 3. CLI remote Control Plane LoopLogs execution (`aisaas project logs --project ... --env sandbox --failures --url ...`)
      const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            logs: [
              {
                command: 'qa.smoke',
                outcome: 'failed',
                failure_code: 'SMOKE_TIMEOUT',
                created_at: '2026-12-22T12:00:00Z',
                duration_ms: 6010,
                message: 'Fetch timed out',
              },
              {
                command: 'qa.smoke',
                outcome: 'succeeded',
                created_at: '2026-12-22T12:01:00Z',
                duration_ms: 210,
              },
            ],
          }),
        )
      })
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      try {
        const port = (server.address() as AddressInfo).port
        const remoteCli = await runCli([
          'project',
          'logs',
          '--project',
          'demo-app',
          '--env',
          'sandbox',
          '--url',
          `http://127.0.0.1:${port}`,
          '--token',
          'test-token',
          '--failures',
          '--json',
        ])
        expect(remoteCli.exitCode).toBe(EXIT_CODES.OK)
        const remoteData = JSON.parse(remoteCli.stdout).data as {
          source: string
          count: number
          failure_summary: {
            total_entries: number
            total_failures: number
            by_code: Array<{ command: string; code: string; count: number; last_seen: string; sample_message: string }>
            slowest_commands: Array<{ command: string; count: number; p50_ms: number; max_ms: number }>
          }
        }
        expect(remoteData.source).toBe('remote_dashboard')
        expect(remoteData.count).toBe(1)
        expect(remoteData.failure_summary.total_entries).toBe(2)
        expect(remoteData.failure_summary.total_failures).toBe(1)
        expect(remoteData.failure_summary.by_code[0]).toEqual({
          command: 'qa.smoke',
          code: 'SMOKE_TIMEOUT',
          count: 1,
          last_seen: '2026-12-22T12:00:00Z',
          sample_message: 'Fetch timed out',
        })
        expect(remoteData.failure_summary.slowest_commands[0]).toEqual({
          command: 'qa.smoke',
          count: 2,
          p50_ms: 3110,
          max_ms: 6010,
        })
      } finally {
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      }
    })
  })
})
