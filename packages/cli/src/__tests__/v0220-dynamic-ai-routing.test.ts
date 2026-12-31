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
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')
const CLI_DIR = resolve(__dirname, '..', '..')

const tempDirs: string[] = []
const activeServers: Array<ReturnType<typeof createServer>> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

interface RecordedRequest {
  method: string
  url: string
  authorization?: string
  body: unknown
}

async function startMockDashboardServer(
  handler: (req: RecordedRequest, res: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let parsed: unknown = undefined
      if (raw.trim().length > 0) {
        try {
          parsed = JSON.parse(raw)
        } catch {
          parsed = raw
        }
      }
      const record: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        authorization: req.headers.authorization,
        body: parsed,
      }
      requests.push(record)
      handler(record, res)
    })
  })
  activeServers.push(server)
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const addr = server.address() as { port: number }
  return { baseUrl: `http://127.0.0.1:${addr.port}`, requests }
}

function linkWorkspaceNodeModules(appDir: string): void {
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
  if (foundTypesNode) {
    mkdirSync(join(nmDir, '@types'), { recursive: true })
    if (!existsSync(join(nmDir, '@types', 'node'))) {
      symlinkSync(foundTypesNode, join(nmDir, '@types', 'node'), 'dir')
    }
  }

  if (!existsSync(join(nmDir, 'hono'))) {
    const honoStubDir = join(nmDir, 'hono')
    mkdirSync(honoStubDir, { recursive: true })
    writeFileSync(
      join(honoStubDir, 'package.json'),
      JSON.stringify({ name: 'hono', version: '4.0.0', types: './index.d.ts' }),
      'utf8',
    )
    writeFileSync(
      join(honoStubDir, 'index.d.ts'),
      `export interface Context<E extends { Bindings?: object } = { Bindings?: object }> {
  env: E['Bindings']
  req: { raw: Request }
  executionCtx?: { waitUntil?(p: Promise<unknown>): void }
}
export class Hono<E extends { Bindings?: object } = { Bindings?: object }> {
  get(path: string, handler: (c: Context<E>) => Response | Promise<Response>): this
  post(path: string, handler: (c: Context<E>) => Response | Promise<Response>): this
  all(path: string, handler: (c: Context<E>) => Response | Promise<Response>): this
}
`,
      'utf8',
    )
  }
}

describe('v0.2.20 Dashboard Dynamic AI Model Routing CLI & Scaffold', () => {
  it('registers agent gateways and agent routing commands in progressive schema discovery', async () => {
    const svcRes = await runCli(['schema', 'console ai', '--json'])
    expect(svcRes.exitCode).toBe(EXIT_CODES.OK)
    const svcData = JSON.parse(svcRes.stdout).data as {
      level: string
      service: string
      resource: string
      commands: Array<{ id: string; path: string }>
    }
    expect(svcData.level).toBe('resource')
    expect(svcData.service).toBe('console')
    expect(svcData.resource).toBe('console ai')
    const aiSubgroups = Array.from(
      new Set(svcData.commands.map((c) => c.path.split(' ')[2])),
    ).sort()
    expect(aiSubgroups).toEqual([
      'capabilities',
      'eval',
      'gateways',
      'models',
      'routing',
      'sandbox',
    ])

    const gwRes = await runCli(['schema', 'console ai gateways', '--json'])
    expect(gwRes.exitCode).toBe(EXIT_CODES.OK)
    const gwData = JSON.parse(gwRes.stdout).data as { commands: Array<{ id: string }> }
    expect(gwData.commands.map((c) => c.id)).toEqual([
      'console.ai.gateways.delete',
      'console.ai.gateways.list',
      'console.ai.gateways.set',
    ])

    const rtRes = await runCli(['schema', 'console ai routing', '--json'])
    expect(rtRes.exitCode).toBe(EXIT_CODES.OK)
    const rtData = JSON.parse(rtRes.stdout).data as { commands: Array<{ id: string }> }
    expect(rtData.commands.map((c) => c.id)).toEqual(['console.ai.routing.set', 'console.ai.routing.show'])
  })

  it('executes agent gateways list and agent gateways set against mock Dashboard HTTP API', async () => {
    let storedGateways: unknown[] = [
      {
        id: 'openai-primary',
        provider: 'openai',
        base_url: 'https://api.openai.com/v1',
        api_key_secret_name: 'OPENAI_API_KEY',
        models: [
          {
            id: 'gpt-4o-mini',
            pricing: { inputPer1M: 0.15, outputPer1M: 0.6 },
          },
        ],
      },
    ]

    const mock = await startMockDashboardServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      if (req.authorization !== 'Bearer tok-gateways-123') {
        res.statusCode = 401
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }))
        return
      }
      if (req.method === 'GET' && req.url === '/v1/control/ai/gateways') {
        res.statusCode = 200
        res.end(
          JSON.stringify({
            ok: true,
            gateways: storedGateways,
            updated_by: 'ops@example.com',
            updated_at: '2026-12-22T10:00:00.000Z',
          }),
        )
        return
      }
      if (req.method === 'PUT' && req.url === '/v1/control/ai/gateways') {
        const body = req.body as { gateways: unknown[] }
        storedGateways = body.gateways
        res.statusCode = 200
        res.end(
          JSON.stringify({
            ok: true,
            gateways: storedGateways,
            updated_by: 'cli-test',
            updated_at: '2026-12-22T11:00:00.000Z',
          }),
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ ok: false, error: 'Not Found' }))
    })

    // 1. GET /v1/control/ai/gateways
    const listRes = await runCli([
      'console', 'ai',
      'gateways',
      'list',
      '--env',
      'sandbox',
      '--url',
      mock.baseUrl,
      '--token',
      'tok-gateways-123',
      '--json',
    ])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    const listEnv = CliEnvelopeSchema.parse(JSON.parse(listRes.stdout))
    expect(listEnv.ok).toBe(true)
    expect(listEnv.command_id).toBe('console.ai.gateways.list')
    expect(listEnv.data).toMatchObject({
      env: 'sandbox',
      gateway_count: 1,
      updated_by: 'ops@example.com',
      updated_at: '2026-12-22T10:00:00.000Z',
    })
    expect(mock.requests[0]).toMatchObject({
      method: 'GET',
      url: '/v1/control/ai/gateways',
      authorization: 'Bearer tok-gateways-123',
    })

    // 2. PUT /v1/control/ai/gateways (--dry-run first, then real write)
    const dir = makeTempDir('aisaas-gateways-file-')
    const gwFile = join(dir, 'gateways.json')
    const nextGatewaysPayload = {
      gateways: [
        {
          id: 'openrouter',
          provider: 'openrouter',
          base_url: 'https://openrouter.ai/api/v1',
          api_key_secret_name: 'OPENROUTER_API_KEY',
          models: [
            {
              id: 'anthropic/claude-3.5-haiku',
              pricing: { inputPer1M: 0.8, outputPer1M: 4.0 },
            },
          ],
        },
        {
          id: 'openai-primary',
          provider: 'openai',
          base_url: 'https://api.openai.com/v1',
          api_key_secret_name: 'OPENAI_API_KEY',
          models: [{ id: 'gpt-4o-mini', pricing: { inputPer1M: 0.15, outputPer1M: 0.6 } }],
        },
      ],
    }
    writeFileSync(gwFile, JSON.stringify(nextGatewaysPayload, null, 2), 'utf8')

    const drySetRes = await runCli([
      'console', 'ai',
      'gateways',
      'set',
      '--env',
      'production',
      '--file',
      gwFile,
      '--dry-run',
      '--json',
    ])
    expect(drySetRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(drySetRes.stdout).data).toMatchObject({
      env: 'production',
      dry_run: true,
      gateway_count: 2,
      endpoint: 'PUT /v1/control/ai/gateways',
    })
    expect(mock.requests).toHaveLength(1)

    const setRes = await runCli([
      'console', 'ai',
      'gateways',
      'set',
      '--env',
      'production',
      '--file',
      gwFile,
      '--url',
      mock.baseUrl,
      '--token',
      'tok-gateways-123',
      '--json',
    ])
    expect(setRes.exitCode).toBe(EXIT_CODES.OK)
    const setEnv = CliEnvelopeSchema.parse(JSON.parse(setRes.stdout))
    expect(setEnv.ok).toBe(true)
    expect(setEnv.command_id).toBe('console.ai.gateways.set')
    expect(setEnv.data).toMatchObject({
      env: 'production',
      dry_run: false,
      gateway_count: 2,
      updated_by: 'cli-test',
    })
    expect(mock.requests[1]).toMatchObject({
      method: 'PUT',
      url: '/v1/control/ai/gateways',
      body: nextGatewaysPayload,
    })

    // 3. Unauthorized token returns AWAITING_AUTH (exit 4) with login hint
    const unauthRes = await runCli([
      'console', 'ai',
      'gateways',
      'list',
      '--env',
      'production',
      '--url',
      mock.baseUrl,
      '--token',
      'wrong-token',
      '--json',
    ])
    expect(unauthRes.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    const unauthEnv = CliEnvelopeSchema.parse(JSON.parse(unauthRes.stdout))
    expect(unauthEnv.error?.code).toBe('AUTH_TOKEN_EXPIRED')
    expect(unauthEnv.error?.hint).toContain('aisaaskit login')

    // 4. Missing credentials fails closed with AUTH_REQUIRED (exit 4)
    const missingAuth = await runCli(['console', 'ai', 'gateways', 'list', '--env', 'sandbox', '--json'])
    expect(missingAuth.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(missingAuth.stdout).error?.code).toBe('AUTH_REQUIRED')

    // 5. Missing --env on write command fails with INVALID_ARGS
    const missingEnv = await runCli(['console', 'ai', 'gateways', 'set', '--file', gwFile, '--json'])
    expect(missingEnv.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
  })

  it('executes agent routing show and agent routing set against mock Dashboard HTTP API (explicit --project & inferred --dir)', async () => {
    let storedRouting: Record<string, unknown> = {
      enabled: true,
      primary: { gateway_id: 'openai-primary', model: 'gpt-4o-mini' },
      fallbacks: [{ gateway_id: 'openrouter', model: 'anthropic/claude-3.5-haiku' }],
      max_steps: 10,
      max_cost_usd: 0.25,
    }

    const mock = await startMockDashboardServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      if (req.authorization !== 'Bearer tok-routing-456') {
        res.statusCode = 401
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }))
        return
      }
      const match = /^\/v1\/projects\/([^/]+)\/environments\/([^/]+)\/ai\/routing$/.exec(req.url)
      if (!match) {
        res.statusCode = 404
        res.end(JSON.stringify({ ok: false, error: 'Not Found' }))
        return
      }
      const projectId = decodeURIComponent(match[1]!)
      const env = decodeURIComponent(match[2]!)

      if (req.method === 'GET') {
        res.statusCode = 200
        res.end(
          JSON.stringify({
            ok: true,
            project_id: projectId,
            env,
            configured: true,
            config: storedRouting,
            resolved: {
              enabled: true,
              primary: {
                gateway_id: 'openai-primary',
                provider: 'openai',
                model: 'gpt-4o-mini',
                base_url: 'https://api.openai.com/v1',
                api_key_secret_name: 'OPENAI_API_KEY',
                pricing: { inputPer1M: 0.15, outputPer1M: 0.6 },
              },
              fallbacks: [],
            },
            updated_by: 'ops@example.com',
            updated_at: '2026-12-22T10:30:00.000Z',
          }),
        )
        return
      }
      if (req.method === 'PUT') {
        storedRouting = req.body as Record<string, unknown>
        res.statusCode = 200
        res.end(
          JSON.stringify({
            ok: true,
            project_id: projectId,
            env,
            configured: true,
            config: storedRouting,
            resolved: {
              enabled: Boolean(storedRouting.enabled),
              primary: {
                gateway_id: 'openrouter',
                provider: 'openrouter',
                model: 'anthropic/claude-3.5-haiku',
                base_url: 'https://openrouter.ai/api/v1',
                api_key_secret_name: 'OPENROUTER_API_KEY',
                pricing: { inputPer1M: 0.8, outputPer1M: 4.0 },
              },
              fallbacks: [],
              canary: storedRouting.canary ?? null,
              emergency_fallback: storedRouting.emergency_fallback ?? null,
              max_steps: storedRouting.max_steps ?? null,
              max_cost_usd: storedRouting.max_cost_usd ?? null,
            },
            updated_by: 'cli-test',
            updated_at: '2026-12-22T11:15:00.000Z',
          }),
        )
        return
      }
      res.statusCode = 405
      res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }))
    })

    // 1. GET /v1/projects/:app/environments/:env/ai/routing
    const showRes = await runCli([
      'console', 'ai',
      'routing',
      'show',
      '--project',
      'chaoschemy',
      '--env',
      'production',
      '--url',
      mock.baseUrl,
      '--token',
      'tok-routing-456',
      '--json',
    ])
    expect(showRes.exitCode).toBe(EXIT_CODES.OK)
    const showEnv = CliEnvelopeSchema.parse(JSON.parse(showRes.stdout))
    expect(showEnv.ok).toBe(true)
    expect(showEnv.command_id).toBe('console.ai.routing.show')
    expect(showEnv.data).toMatchObject({
      project_id: 'chaoschemy',
      env: 'production',
      configured: true,
      updated_by: 'ops@example.com',
    })
    expect(mock.requests[0]).toMatchObject({
      method: 'GET',
      url: '/v1/projects/chaoschemy/environments/production/ai/routing',
    })

    // 2. PUT /v1/projects/:app/environments/:env/ai/routing
    const dir = makeTempDir('aisaas-routing-file-')
    const routingFile = join(dir, 'routing.json')
    const routingPayload = {
      enabled: true,
      primary: { gateway_id: 'openrouter', model: 'anthropic/claude-3.5-haiku' },
      fallbacks: [{ gateway_id: 'openai-primary', model: 'gpt-4o-mini' }],
      canary: {
        gateway_id: 'openai-primary',
        model: 'gpt-4.1-mini',
        rollout_percent: 20,
      },
      emergency_fallback: {
        enabled: false,
        gateway_id: 'openai-primary',
        model: 'gpt-4o-mini',
      },
      max_steps: 12,
      max_cost_usd: 0.3,
    }
    writeFileSync(routingFile, JSON.stringify(routingPayload, null, 2), 'utf8')

    const dryRes = await runCli([
      'console', 'ai',
      'routing',
      'set',
      '--project',
      'chaoschemy',
      '--env',
      'sandbox',
      '--file',
      routingFile,
      '--dry-run',
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(dryRes.stdout).data).toMatchObject({
      project_id: 'chaoschemy',
      env: 'sandbox',
      dry_run: true,
      endpoint: 'PUT /v1/projects/chaoschemy/environments/sandbox/ai/routing',
    })
    expect(mock.requests).toHaveLength(1)

    const setRes = await runCli([
      'console', 'ai',
      'routing',
      'set',
      '--project',
      'chaoschemy',
      '--env',
      'sandbox',
      '--file',
      routingFile,
      '--url',
      mock.baseUrl,
      '--token',
      'tok-routing-456',
      '--json',
    ])
    expect(setRes.exitCode).toBe(EXIT_CODES.OK)
    const setEnv = CliEnvelopeSchema.parse(JSON.parse(setRes.stdout))
    expect(setEnv.ok).toBe(true)
    expect(setEnv.command_id).toBe('console.ai.routing.set')
    expect(setEnv.data).toMatchObject({
      project_id: 'chaoschemy',
      env: 'sandbox',
      dry_run: false,
      configured: true,
      updated_by: 'cli-test',
    })
    expect(mock.requests[1]).toMatchObject({
      method: 'PUT',
      url: '/v1/projects/chaoschemy/environments/sandbox/ai/routing',
      body: routingPayload,
    })

    // 3. Infers --project from --dir when inside a project directory
    const projectDir = makeTempDir('aisaas-routing-inferred-')
    writeFileSync(
      join(projectDir, 'aisaas.config.ts'),
      `export default { projectId: 'inferred-site' }\n`,
      'utf8',
    )
    const inferredRes = await runCli([
      'console', 'ai',
      'routing',
      'show',
      '--dir',
      projectDir,
      '--env',
      'sandbox',
      '--url',
      mock.baseUrl,
      '--token',
      'tok-routing-456',
      '--json',
    ])
    expect(inferredRes.exitCode).toBe(EXIT_CODES.OK)
    expect(mock.requests[2]).toMatchObject({
      method: 'GET',
      url: '/v1/projects/inferred-site/environments/sandbox/ai/routing',
    })

    // 4. Rejects missing --project outside project dir and invalid --env local
    const emptyDir = makeTempDir('aisaas-empty-')
    const missingApp = await runCli(
      [
        'console', 'ai',
        'routing',
        'show',
        '--env',
        'sandbox',
        '--url',
        mock.baseUrl,
        '--token',
        'tok-routing-456',
        '--json',
      ],
      { cwd: emptyDir },
    )
    expect(missingApp.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingApp.stdout).error?.code).toBe('MISSING_PROJECT_ID')

    const badEnv = await runCli([
      'console', 'ai',
      'routing',
      'show',
      '--project',
      'chaoschemy',
      '--env',
      'local',
      '--url',
      mock.baseUrl,
      '--token',
      'tok-routing-456',
      '--json',
    ])
    expect(badEnv.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
  })

  it('scaffolds server/agent.ts using createDynamicAiRouter, compiles cleanly with tsc --noEmit, and passes aisaas project verify', async () => {
    const root = makeTempDir('aisaas-v0220-agent-scaffold-')
    const appDir = join(root, 'dynamic-agent-app')

    const initRes = await runCli([
      'project',
      'init',
      'Dynamic Agent App',
      '--template',
      'tool-first',
      '--dir',
      appDir,
      '--json',
    ])
    expect(initRes.exitCode).toBe(EXIT_CODES.OK)

    const addRes = await runCli(['project', 'add', 'agent', '--dir', appDir, '--json'])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)

    const agentSrc = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
    expect(agentSrc).toContain('AISAAS_DASHBOARD_URL?: string')
    expect(agentSrc).toContain('AISAAS_DASHBOARD_TOKEN?: string')
    expect(agentSrc).toContain('AISAAS_ENV?: string')
    expect(agentSrc).toContain('createDynamicAiRouter')
    expect(agentSrc).toContain('dynamicRouter.resolveRoute(actorOwnerId)')
    expect(agentSrc).toContain('createRequestScopedAiRouter')
    expect(agentSrc).toContain('maxSteps: 10')
    expect(agentSrc).toContain('maxCostUsd: 0.25')
    expect(agentSrc).not.toContain('as never')

    // Passes aisaas project verify --json
    const verifyRes = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifyRes.exitCode, `app verify failed:\n${verifyRes.stdout}`).toBe(EXIT_CODES.OK)
    const verifyData = JSON.parse(verifyRes.stdout).data as { passed: boolean }
    expect(verifyData.passed).toBe(true)

    // Strict tsc --noEmit on scaffolded server/agent.ts (Mode A)
    linkWorkspaceNodeModules(appDir)
    const tsconfigPath = join(appDir, 'tsconfig.dynamic-ai-check.json')
    writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: ['node'],
          },
          include: ['server/agent.ts'],
        },
        null,
        2,
      ),
      'utf8',
    )

    const tscBin = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsc')
    const tscRun = spawnSync(tscBin, ['-p', tsconfigPath], {
      cwd: appDir,
      encoding: 'utf8',
    })
    expect(tscRun.status, `tsc failed (Mode A):\n${tscRun.stdout}\n${tscRun.stderr}`).toBe(0)

    // Also upgrade to Mode B (--with-sandbox), verify and compile cleanly
    const sandboxAdd = await runCli([
      'project',
      'add',
      'agent',
      '--with-sandbox',
      '--dir',
      appDir,
      '--json',
    ])
    expect(sandboxAdd.exitCode).toBe(EXIT_CODES.OK)

    const verifySandbox = await runCli(['project', 'verify', '--dir', appDir, '--json'])
    expect(verifySandbox.exitCode).toBe(EXIT_CODES.OK)

    const tscRunB = spawnSync(tscBin, ['-p', tsconfigPath], {
      cwd: appDir,
      encoding: 'utf8',
    })
    expect(tscRunB.status, `tsc failed (Mode B):\n${tscRunB.stdout}\n${tscRunB.stderr}`).toBe(0)
  }, 30_000)
})
