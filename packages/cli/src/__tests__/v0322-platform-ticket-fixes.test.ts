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
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { isFailedSessionRecord } from '../services/console/ai/eval.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CLI_DIR = resolve(__dirname, '..', '..')
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function initSampleApp(name = 'Platform Ticket Demo'): Promise<string> {
  const root = makeTempDir('aisaas-v0322-tickets-')
  const appDir = join(root, 'ticket-demo')
  const res = await runCli([
    'project',
    'init',
    name,
    '--template',
    'tool-first',
    '--dir',
    appDir,
    '--json',
  ])
  expect(res.exitCode).toBe(EXIT_CODES.OK)
  return appDir
}

function linkWorkspaceKit(appDir: string): void {
  const nmDir = join(appDir, 'node_modules')
  const scopeDir = join(nmDir, '@aisaaskit')
  mkdirSync(scopeDir, { recursive: true })
  symlinkSync(resolve(REPO_ROOT, 'packages', 'core'), join(scopeDir, 'core'), 'dir')
  symlinkSync(resolve(REPO_ROOT, 'packages', 'kit'), join(scopeDir, 'kit'), 'dir')
  symlinkSync(resolve(REPO_ROOT, 'packages', 'agent'), join(scopeDir, 'agent'), 'dir')

  for (const dep of ['hono', 'zod']) {
    const candidates = [
      resolve(REPO_ROOT, 'packages', 'kit', 'node_modules', dep),
      resolve(CLI_DIR, 'node_modules', dep),
      resolve(REPO_ROOT, 'node_modules', dep),
    ]
    const found = candidates.find((p) => existsSync(p))
    if (found && !existsSync(join(nmDir, dep))) {
      symlinkSync(found, join(nmDir, dep), 'dir')
    }
  }

  const typesNodeCandidates = [
    resolve(CLI_DIR, 'node_modules', '@types', 'node'),
    resolve(REPO_ROOT, 'node_modules', '@types', 'node'),
  ]
  const foundTypesNode = typesNodeCandidates.find((p) => existsSync(p))
  if (foundTypesNode && !existsSync(join(nmDir, '@types', 'node'))) {
    mkdirSync(join(nmDir, '@types'), { recursive: true })
    symlinkSync(foundTypesNode, join(nmDir, '@types', 'node'), 'dir')
  }
}

describe('v0.3.22 _platform ticket regression fixes', () => {
  describe('TK-9388a28d43c7: project add agent preserves customized files unless --force is passed', () => {
    it('preserves customized server/agent.ts, AgentChat.tsx, CopilotPage.tsx, and tests/agent.eval.ts while syncing config/profile/env/server wiring, and overwrites only on --force', async () => {
      const appDir = await initSampleApp()

      const add1 = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
      expect(add1.exitCode).toBe(EXIT_CODES.OK)

      // Customize all 4 scaffolded files
      const agentPath = join(appDir, 'server', 'agent.ts')
      const chatPath = join(appDir, 'web', 'src', 'components', 'AgentChat.tsx')
      const copilotPath = join(appDir, 'web', 'src', 'pages', 'CopilotPage.tsx')
      const evalPath = join(appDir, 'tests', 'agent.eval.ts')

      const customAgent = `// CUSTOM_DOMAIN_AGENT_LOGIC\n${readFileSync(agentPath, 'utf8')}`
      const customChat = `// CUSTOM_AGENT_CHAT_UI\n${readFileSync(chatPath, 'utf8')}`
      const customCopilot = `// CUSTOM_COPILOT_PAGE\n${readFileSync(copilotPath, 'utf8')}`
      const customEval = `// CUSTOM_AGENT_EVAL_SUITE\n${readFileSync(evalPath, 'utf8')}`

      writeFileSync(agentPath, customAgent, 'utf8')
      writeFileSync(chatPath, customChat, 'utf8')
      writeFileSync(copilotPath, customCopilot, 'utf8')
      writeFileSync(evalPath, customEval, 'utf8')

      // Remove aisaas.config.ts capability entry and .dev.vars.example to verify config/env sync STILL runs
      const configPath = join(appDir, 'aisaas.config.ts')
      writeFileSync(
        configPath,
        readFileSync(configPath, 'utf8').replace("'agent'", "'analytics'"),
        'utf8',
      )
      rmSync(join(appDir, '.dev.vars.example'))

      // Re-run `project add agent` WITHOUT --force
      const resync = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
      expect(resync.exitCode).toBe(EXIT_CODES.OK)
      const resyncEnv = CliEnvelopeSchema.parse(JSON.parse(resync.stdout))
      const resyncData = resyncEnv.data as {
        files_written: string[]
        already_scaffolded_files?: string[]
        notices: string[]
      }

      // All 4 customized files are preserved and reported in already_scaffolded_files & notices
      expect(readFileSync(agentPath, 'utf8')).toBe(customAgent)
      expect(readFileSync(chatPath, 'utf8')).toBe(customChat)
      expect(readFileSync(copilotPath, 'utf8')).toBe(customCopilot)
      expect(readFileSync(evalPath, 'utf8')).toBe(customEval)

      expect(resyncData.already_scaffolded_files).toEqual(
        expect.arrayContaining([
          'server/agent.ts',
          'web/src/components/AgentChat.tsx',
          'web/src/pages/CopilotPage.tsx',
          'tests/agent.eval.ts',
        ]),
      )
      expect(resyncData.files_written).not.toContain('server/agent.ts')
      expect(resyncData.files_written).not.toContain('web/src/components/AgentChat.tsx')
      expect(resyncData.files_written).not.toContain('web/src/pages/CopilotPage.tsx')
      expect(resyncData.files_written).not.toContain('tests/agent.eval.ts')
      expect(
        resyncData.notices.some(
          (n) => n.includes('Preserved existing file(s) without overwriting') && n.includes('--force'),
        ),
      ).toBe(true)

      // Config and .dev.vars.example were STILL synced
      expect(resyncData.files_written).toContain('aisaas.config.ts')
      expect(resyncData.files_written).toContain('.dev.vars.example')
      expect(readFileSync(configPath, 'utf8')).toContain("'agent'")
      expect(existsSync(join(appDir, '.dev.vars.example'))).toBe(true)

      // Re-run with `--with-sandbox` (still without --force) -> customized server/agent.ts is STILL preserved while wrangler.jsonc & profile.yaml sync
      const sandboxNoForce = await runCli([
        'project',
        'add',
        'agent',
        '--with-sandbox',
        '--dir',
        appDir,
        '--json',
      ])
      expect(sandboxNoForce.exitCode).toBe(EXIT_CODES.OK)
      const sandboxNoForceData = JSON.parse(sandboxNoForce.stdout).data as {
        files_written: string[]
        already_scaffolded_files?: string[]
      }
      expect(readFileSync(agentPath, 'utf8')).toBe(customAgent)
      expect(sandboxNoForceData.already_scaffolded_files).toContain('server/agent.ts')
      expect(sandboxNoForceData.files_written).toContain('wrangler.jsonc')
      expect(sandboxNoForceData.files_written).toContain('.aisaas/profile.yaml')

      // Re-run WITH `--force` -> overwrites customized files with fresh scaffold
      const forced = await runCli([
        'project',
        'add',
        'agent',
        '--with-sandbox',
        '--force',
        '--dir',
        appDir,
        '--json',
      ])
      expect(forced.exitCode).toBe(EXIT_CODES.OK)
      const forcedData = JSON.parse(forced.stdout).data as {
        files_written: string[]
        already_scaffolded_files?: string[]
      }
      expect(forcedData.already_scaffolded_files).toBeUndefined()
      expect(forcedData.files_written).toEqual(
        expect.arrayContaining([
          'server/agent.ts',
          'web/src/components/AgentChat.tsx',
          'web/src/pages/CopilotPage.tsx',
          'tests/agent.eval.ts',
        ]),
      )
      expect(readFileSync(agentPath, 'utf8')).not.toContain('CUSTOM_DOMAIN_AGENT_LOGIC')
      expect(readFileSync(agentPath, 'utf8')).toContain("'@aisaaskit/agent/sandbox'")
    })
  })

  describe('TK-a50bb41fe34c: generated server/agent.ts skips QA usage cost forwarding on X-AISaaS-QA: 1 / qa- visitor', () => {
    it('executes generated server/agent.ts and skips usage-cost forwarding for QA requests while forwarding real human requests', async () => {
      const appDir = await initSampleApp()
      const addRes = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
      expect(addRes.exitCode).toBe(EXIT_CODES.OK)

      const agentSrc = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
      expect(agentSrc).toContain('isQaAgentRequest')
      expect(agentSrc).toContain('AISAAS_FORWARD_QA_USAGE')
      expect(agentSrc).toContain('isQa: isQaRequest')

      linkWorkspaceKit(appDir)

      // Compile generated server/agent.ts + runtime harness via tsc and execute with node
      const runnerScript = join(appDir, 'verify-qa-usage-cost.ts')
      writeFileSync(
        runnerScript,
        `import { forwardAgentUsageCost, isQaAgentRequest, registerAgentRoutes } from './server/agent.js'

const usagePosts: Array<{ url: string; body: unknown }> = []
const originalFetch = globalThis.fetch

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input)
  if (url.includes('/usage-costs/batch')) {
    usagePosts.push({ url, body: JSON.parse(String(init?.body ?? '{}')) })
    return new Response(JSON.stringify({ accepted: 1, duplicates: 0, rejected: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  if (url.includes('/chat/completions')) {
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: 'gpt-4o-mini',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  return originalFetch(input, init)
}) as typeof fetch

// Minimal Hono-like router to invoke /api/agent/chat handler directly
type RouteHandler = (c: any) => Promise<Response>
const postRoutes = new Map<string, RouteHandler>()
const mockApp = {
  post(path: string, handler: RouteHandler) { postRoutes.set(path, handler) },
  get() {},
  all() {},
} as any

registerAgentRoutes(mockApp)
const chatHandler = postRoutes.get('/api/agent/chat')!
if (!chatHandler) throw new Error('missing /api/agent/chat route')

const baseEnv = {
  ENVIRONMENT: 'sandbox',
  AISAAS_PROJECT_ID: 'ticket-demo',
  AISAAS_CONSOLE_URL: 'https://console.example.test',
  AISAAS_CONSOLE_TOKEN: 'tok-console-123',
  AI_GATEWAY_URL: 'https://gateway.example.test/v1',
  AI_API_KEY: 'sk-test-key',
}

async function invokeChat(url: string, headers: Record<string, string>, envOverride: Record<string, string> = {}) {
  const pending: Promise<unknown>[] = []
  const req = new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ prompt: 'hi', stream: false }),
  })
  const res = await chatHandler({
    env: { ...baseEnv, ...envOverride },
    req: { raw: req },
    executionCtx: { waitUntil: (p: Promise<unknown>) => pending.push(p) },
  })
  if (!res.ok) throw new Error('chat returned ' + res.status + ': ' + (await res.text()))
  await Promise.allSettled(pending)
}

// 1. QA header -> skipped
await invokeChat('https://app.example.com/api/agent/chat', { 'X-AISaaS-QA': '1' })
// 2. QA visitor header -> skipped
await invokeChat('https://app.example.com/api/agent/chat', { 'X-Visitor-Id': 'qa-patrol-42' })
// 3. QA query string -> skipped
await invokeChat('https://app.example.com/api/agent/chat?utm_source=qa', {})
// 4. internal=1 query string -> skipped
await invokeChat('https://app.example.com/api/agent/chat?internal=1', {})

const afterQaCount = usagePosts.length

// 5. Real human request -> forwarded
await invokeChat('https://app.example.com/api/agent/chat', { 'X-Visitor-Id': 'v_realuser12345' })
const afterHumanCount = usagePosts.length

// 6. QA request with explicit AISAAS_FORWARD_QA_USAGE=1 -> forwarded with is_qa: true
await invokeChat(
  'https://app.example.com/api/agent/chat',
  { 'X-AISaaS-QA': '1' },
  { AISAAS_FORWARD_QA_USAGE: '1' },
)
const afterOptInCount = usagePosts.length

// 7. Direct forwardAgentUsageCost check with is_qa record
forwardAgentUsageCost(
  baseEnv,
  {
    project_id: 'ticket-demo',
    env: 'sandbox',
    operation_id: 'op-qa',
    attempt_id: 'att-qa',
    actor_key: 'qa-actor',
    feature: 'agent',
    provider: 'openai',
    model: 'gpt-4o-mini',
    tokens_in: 10,
    tokens_out: 5,
    cost_usd: 0.0001,
    latency_ms: 50,
    schema_ok: true,
    guardrail_passed: true,
    occurred_at: '2026-12-24T00:00:00.000Z',
    is_qa: true,
  },
)
const afterDirectQaCount = usagePosts.length

console.log(JSON.stringify({
  isQaHeader: isQaAgentRequest(new Request('https://app.example.com/api/agent/chat', { headers: { 'X-AISaaS-QA': '1' } })),
  isQaVisitor: isQaAgentRequest(new Request('https://app.example.com/api/agent/chat', { headers: { 'X-Visitor-Id': 'qa-123' } })),
  isHuman: isQaAgentRequest(new Request('https://app.example.com/api/agent/chat', { headers: { 'X-Visitor-Id': 'v_realuser12345' } })),
  afterQaCount,
  afterHumanCount,
  afterOptInCount,
  afterDirectQaCount,
  optInRecord: (usagePosts[1]?.body as any)?.records?.[0] ?? null,
}))
`,
        'utf8',
      )

      writeFileSync(
        join(appDir, 'hono-stub.d.ts'),
        `declare module 'hono' {
  export interface Hono<E = any> {
    post(path: string, handler: (c: any) => any): any
    get(path: string, handler: (c: any) => any): any
    all(path: string, handler: (c: any) => any): any
  }
}
`,
        'utf8',
      )

      const tsconfigPath = join(appDir, 'tsconfig.qa-check.json')
      writeFileSync(
        tsconfigPath,
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              strict: true,
              skipLibCheck: true,
              outDir: './dist-qa-check',
              types: ['node'],
            },
            include: ['hono-stub.d.ts', 'server/agent.ts', 'verify-qa-usage-cost.ts'],
          },
          null,
          2,
        ),
        'utf8',
      )

      const tscBin = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsc')
      const tscRun = spawnSync(tscBin, ['-p', tsconfigPath], { cwd: appDir, encoding: 'utf8' })
      expect(tscRun.status, `tsc failed:\nstdout:\n${tscRun.stdout}\nstderr:\n${tscRun.stderr}`).toBe(0)

      const run = spawnSync(process.execPath, [join(appDir, 'dist-qa-check', 'verify-qa-usage-cost.js')], {
        cwd: appDir,
        encoding: 'utf8',
      })
      expect(run.status, `node failed:\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`).toBe(0)

      const parsed = JSON.parse(run.stdout.trim()) as {
        isQaHeader: boolean
        isQaVisitor: boolean
        isHuman: boolean
        afterQaCount: number
        afterHumanCount: number
        afterOptInCount: number
        afterDirectQaCount: number
        optInRecord: { is_qa?: boolean; traffic_class?: string } | null
      }

      expect(parsed.isQaHeader).toBe(true)
      expect(parsed.isQaVisitor).toBe(true)
      expect(parsed.isHuman).toBe(false)
      expect(parsed.afterQaCount).toBe(0)
      expect(parsed.afterHumanCount).toBe(1)
      expect(parsed.afterOptInCount).toBe(2)
      expect(parsed.afterDirectQaCount).toBe(2)
      expect(parsed.optInRecord).toMatchObject({ is_qa: true, traffic_class: 'qa' })
    })
  })

  describe('TK-63f1143ec05e: ai eval harvest recognises max_steps_exceeded, gateway 500, and stuck active sessions', () => {
    it('classifies failed sessions accurately via isFailedSessionRecord', () => {
      // Failed sessions
      expect(
        isFailedSessionRecord({ id: 's1', status: 'failed', stopReason: 'max_steps_exceeded' }),
      ).toBe(true)
      expect(
        isFailedSessionRecord({ id: 's2', status: 'completed', stopReason: 'max_steps_exceeded' }),
      ).toBe(true)
      expect(
        isFailedSessionRecord({ id: 's3', status: 'completed', stop_reason: 'max_cost_exceeded' }),
      ).toBe(true)
      expect(
        isFailedSessionRecord({ id: 's4', status: 'completed', stopReason: 'tool_loop_detected' }),
      ).toBe(true)
      expect(
        isFailedSessionRecord({
          id: 's5',
          status: 'failed',
          stopReason: 'error',
          error: 'Gateway HTTP 500',
        }),
      ).toBe(true)
      expect(
        isFailedSessionRecord({
          id: 's6',
          status: 'completed',
          lastError: 'Upstream 502 Bad Gateway',
        }),
      ).toBe(true)
      expect(
        isFailedSessionRecord({
          id: 's7',
          status: 'active',
          messages: [{ role: 'user', content: 'Crashed before assistant replied' }],
        }),
      ).toBe(true)
      expect(
        isFailedSessionRecord({
          id: 's8',
          status: 'active',
          messages: [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: '   ' },
          ],
        }),
      ).toBe(true)

      // Healthy / non-failed sessions
      expect(
        isFailedSessionRecord({
          id: 'ok-1',
          status: 'completed',
          stopReason: 'completed',
          messages: [
            { role: 'user', content: 'Hi' },
            { role: 'assistant', content: 'Hello there!' },
          ],
        }),
      ).toBe(false)
      expect(
        isFailedSessionRecord({
          id: 'ok-2',
          status: 'awaiting_approval',
          stopReason: 'awaiting_approval',
          messages: [{ role: 'user', content: 'Run deploy' }],
        }),
      ).toBe(false)
      expect(
        isFailedSessionRecord({
          id: 'ok-3',
          status: 'active',
          messages: [
            { role: 'user', content: 'Hi' },
            { role: 'assistant', content: 'Here is my reply.' },
          ],
        }),
      ).toBe(false)
    })

    it('harvests max_steps_exceeded and gateway-500 AgentSessionRecords via `ai eval harvest --session-file`', async () => {
      const dir = makeTempDir('aisaas-v0322-harvest-')
      const jsonlPath = join(dir, 'agent-sessions.jsonl')

      writeFileSync(
        jsonlPath,
        [
          // Healthy completed session -> skipped
          JSON.stringify({
            id: 'sess-healthy',
            status: 'completed',
            stopReason: 'completed',
            messages: [
              { role: 'user', content: 'Normal question' },
              { role: 'assistant', content: 'Normal answer' },
            ],
          }),
          // New kit max_steps_exceeded session -> harvested
          JSON.stringify({
            id: 'sess-max-steps',
            status: 'failed',
            stopReason: 'max_steps_exceeded',
            messages: [{ role: 'user', content: 'Loop until max steps exceeded' }],
          }),
          // Legacy max_steps_exceeded session (status still 'completed') -> harvested
          JSON.stringify({
            id: 'sess-legacy-max-steps',
            status: 'completed',
            stopReason: 'max_steps_exceeded',
            messages: [{ role: 'user', content: 'Legacy max steps session' }],
          }),
          // New kit gateway 500 session -> harvested
          JSON.stringify({
            id: 'sess-gateway-500',
            status: 'failed',
            stopReason: 'error',
            error: 'AI Gateway HTTP 500 Internal Server Error',
            messages: [{ role: 'user', content: 'Trigger gateway 500' }],
          }),
          // Legacy stuck active session from gateway 500 crash (no assistant reply) -> harvested
          JSON.stringify({
            id: 'sess-stuck-active-500',
            status: 'active',
            messages: [{ role: 'user', content: 'Stuck active after 500 crash' }],
          }),
        ].join('\n') + '\n',
        'utf8',
      )

      const res = await runCli([
        'console', 'ai',
        'eval',
        'harvest',
        '--project',
        'demo-agent',
        '--dir',
        dir,
        '--session-file',
        jsonlPath,
        '--limit',
        '10',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)

      const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
      expect(env.ok).toBe(true)
      const data = env.data as {
        harvested_count: number
        candidates: Array<{
          source_ref: string
          expected: Record<string, unknown>
        }>
      }

      expect(data.harvested_count).toBe(4)
      const refs = data.candidates.map((c) => c.source_ref)
      expect(refs).toEqual([
        expect.stringContaining('#sess-max-steps'),
        expect.stringContaining('#sess-legacy-max-steps'),
        expect.stringContaining('#sess-gateway-500'),
        expect.stringContaining('#sess-stuck-active-500'),
      ])
      expect(refs.some((r) => r.includes('sess-healthy'))).toBe(false)
      expect(data.candidates[0]!.expected).toMatchObject({
        observed_stop_reason: 'max_steps_exceeded',
      })
      expect(data.candidates[2]!.expected).toMatchObject({
        observed_stop_reason: 'error',
        observed_error: 'AI Gateway HTTP 500 Internal Server Error',
      })
    })
  })
})
