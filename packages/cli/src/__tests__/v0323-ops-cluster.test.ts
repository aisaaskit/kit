import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []
const servers: Server[] = []
const originalHome = process.env.AISAAS_HOME_DIR
let cwd = ''

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

interface RecordedRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: unknown
}

async function startMockClusterServer(
  handler: (req: RecordedRequest, res: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: unknown = undefined
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw)
        } catch {
          body = raw
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
      }
      requests.push(recorded)
      handler(recorded, res)
    })
  })
  servers.push(server)
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock cluster server')
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}`, requests }
}

beforeEach(() => {
  process.env.AISAAS_HOME_DIR = makeTempDir('aisaas-v0323-cluster-home-')
  cwd = makeTempDir('aisaas-v0323-cluster-cwd-')
})

afterEach(async () => {
  vi.unstubAllGlobals()
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolveClose) => s.close(() => resolveClose()))
  }
  if (originalHome === undefined) delete process.env.AISAAS_HOME_DIR
  else process.env.AISAAS_HOME_DIR = originalHome
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.3.23 ops cluster CLI command suite', () => {
  describe('progressive schema discovery', () => {
    it('discovers all 12 commands via `schema "ops cluster"` and resolves `ops.cluster.dispatch`, `ops.cluster.dispatch.complete`, and `ops.cluster.intake`', async () => {
      const resResource = await runCli(['schema', 'ops cluster', '--json'], { cwd })
      expect(resResource.exitCode).toBe(EXIT_CODES.OK)
      const envResource = CliEnvelopeSchema.parse(JSON.parse(resResource.stdout))
      const dataResource = envResource.data as {
        level: string
        service: string
        resource: string
        commands: Array<{ id: string; path: string }>
      }
      expect(dataResource.level).toBe('resource')
      expect(dataResource.service).toBe('ops')
      expect(dataResource.resource).toBe('ops cluster')
      expect(dataResource.commands.map((c) => c.id)).toEqual([
        'ops.cluster.breaker.list',
        'ops.cluster.breaker.reset',
        'ops.cluster.category.list',
        'ops.cluster.category.set',
        'ops.cluster.dispatch',
        'ops.cluster.dispatch.complete',
        'ops.cluster.intake',
        'ops.cluster.pause',
        'ops.cluster.register',
        'ops.cluster.remove',
        'ops.cluster.resume',
        'ops.cluster.status',
      ])

      const resDispatch = await runCli(['schema', 'ops cluster dispatch', '--json'], { cwd })
      expect(resDispatch.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(resDispatch.stdout).data.command.id).toBe('ops.cluster.dispatch')

      const resComplete = await runCli(['schema', 'ops cluster dispatch complete', '--json'], { cwd })
      expect(resComplete.exitCode).toBe(EXIT_CODES.OK)
      const completeCmd = JSON.parse(resComplete.stdout).data.command as {
        id: string
        path: string[]
        supports: { dryRun: boolean }
        inputSchema: { required: string[]; properties: Record<string, unknown> }
      }
      expect(completeCmd.id).toBe('ops.cluster.dispatch.complete')
      expect(completeCmd.path).toEqual(['ops', 'cluster', 'dispatch', 'complete'])
      expect(completeCmd.supports.dryRun).toBe(true)
      expect(completeCmd.inputSchema.required).toEqual(['status'])
      expect(Object.keys(completeCmd.inputSchema.properties)).toEqual(
        expect.arrayContaining(['id', 'dispatch-id', 'status', 'note', 'env', 'console-env', 'url', 'token']),
      )

      const resCmd = await runCli(['schema', 'ops.cluster.register', '--json'], { cwd })
      expect(resCmd.exitCode).toBe(EXIT_CODES.OK)
      const envCmd = CliEnvelopeSchema.parse(JSON.parse(resCmd.stdout))
      const dataCmd = envCmd.data as {
        level: string
        command: {
          id: string
          path: string[]
          auth: string
          supports: { dryRun: boolean }
          inputSchema: { required: string[]; properties: Record<string, unknown> }
        }
      }
      expect(dataCmd.level).toBe('command')
      expect(dataCmd.command.id).toBe('ops.cluster.register')
      expect(dataCmd.command.path).toEqual(['ops', 'cluster', 'register'])
      expect(dataCmd.command.auth).toBe('required')
      expect(dataCmd.command.supports.dryRun).toBe(true)
      expect(dataCmd.command.inputSchema.required).toEqual(['agent-id', 'role', 'model'])
      expect(Object.keys(dataCmd.command.inputSchema.properties)).toEqual(
        expect.arrayContaining([
          'agent-id',
          'runner',
          'role',
          'model',
          'display-name',
          'categories',
          'skills',
          'max-concurrency',
          'priority',
          'status',
          'env',
        ]),
      )
    })
  })

  describe('--dry-run previews (zero network, no auth required)', () => {
    it('previews register, pause, resume, remove, category set, and dispatch', async () => {
      const fetchMock = vi.fn(async () => {
        throw new Error('network must not be called during --dry-run')
      })
      vi.stubGlobal('fetch', fetchMock)

      // 1. register
      const regRes = await runCli(
        [
          'ops',
          'cluster',
          'register',
          '--agent-id',
          'coder-01',
          '--role',
          'coder',
          '--model',
          'gemini-carbon-high',
          '--display-name',
          'Primary Coder',
          '--categories',
          'bug,feature,sdk_bug',
          '--skills',
          'aisaaskit-loop-qa,aisaaskit-dev',
          '--max-concurrency',
          '3',
          '--priority',
          '50',
          '--status',
          'online',
          '--env',
          'sandbox',
          '--dry-run',
          '--json',
        ],
        { cwd },
      )
      expect(regRes.exitCode).toBe(EXIT_CODES.OK)
      const regData = JSON.parse(regRes.stdout).data as Record<string, unknown>
      expect(regData).toMatchObject({
        dry_run: true,
        env: 'sandbox',
        method: 'POST',
        path: '/v1/control/cluster/agents/register',
        payload: {
          agent_id: 'coder-01',
          runner_id: hostname(),
          role: 'coder',
          model_profile: 'gemini-carbon-high',
          display_name: 'Primary Coder',
          categories: ['bug', 'feature', 'sdk_bug'],
          skills: ['aisaaskit-loop-qa', 'aisaaskit-dev'],
          max_concurrency: 3,
          priority: 50,
          status: 'online',
        },
      })

      // 2. pause (positional)
      const pauseRes = await runCli(
        ['ops', 'cluster', 'pause', 'coder-01', '--dry-run', '--json'],
        { cwd },
      )
      expect(pauseRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(pauseRes.stdout).data).toEqual({
        dry_run: true,
        env: 'production',
        agent_id: 'coder-01',
        method: 'PATCH',
        path: '/v1/control/cluster/agents/coder-01',
        payload: { status: 'paused' },
      })

      // 3. resume (--id flag)
      const resumeRes = await runCli(
        ['ops', 'cluster', 'resume', '--id', 'coder-01', '--env', 'sandbox', '--dry-run', '--json'],
        { cwd },
      )
      expect(resumeRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(resumeRes.stdout).data).toEqual({
        dry_run: true,
        env: 'sandbox',
        agent_id: 'coder-01',
        method: 'PATCH',
        path: '/v1/control/cluster/agents/coder-01',
        payload: { status: 'online' },
      })

      // 4. remove
      const removeRes = await runCli(
        ['ops', 'cluster', 'remove', '--env', 'production', 'coder-01', '--dry-run', '--json'],
        { cwd },
      )
      expect(removeRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(removeRes.stdout).data).toEqual({
        dry_run: true,
        env: 'production',
        agent_id: 'coder-01',
        method: 'DELETE',
        path: '/v1/control/cluster/agents/coder-01',
      })

      // 5. category set (positional key + boolean flags)
      const catSetRes = await runCli(
        [
          'ops',
          'cluster',
          'category',
          'set',
          'competitor_research',
          '--skill',
          'aisaaskit-site-discovery',
          '--label',
          'Competitor Research',
          '--emoji',
          '🔍',
          '--description',
          'Analyze competitors and keyword gaps',
          '--mode',
          'research_analysis',
          '--roles',
          'researcher,growth',
          '--model',
          'gemini-neon-high',
          '--auto-close',
          'false',
          '--require-review',
          'true',
          '--prompt',
          'Return structured table',
          '--enabled',
          'true',
          '--dry-run',
          '--json',
        ],
        { cwd },
      )
      expect(catSetRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(catSetRes.stdout).data).toMatchObject({
        dry_run: true,
        env: 'production',
        method: 'PATCH',
        path: '/v1/control/cluster/categories/competitor_research',
        fallback_method: 'POST',
        fallback_path: '/v1/control/cluster/categories',
        payload: {
          category_key: 'competitor_research',
          key: 'competitor_research',
          skill_id: 'aisaaskit-site-discovery',
          label: 'Competitor Research',
          emoji: '🔍',
          description: 'Analyze competitors and keyword gaps',
          execution_mode: 'research_analysis',
          mode: 'research_analysis',
          preferred_roles: ['researcher', 'growth'],
          roles: ['researcher', 'growth'],
          preferred_model_profile: 'gemini-neon-high',
          auto_close: false,
          require_review: true,
          skill_prompt: 'Return structured table',
          enabled: true,
        },
      })

      // 6. dispatch (positional ticket + explicit project + runner + mark-running)
      const dispatchRes = await runCli(
        [
          'ops',
          'cluster',
          'dispatch',
          'TK-404',
          '--project',
          'chaos',
          '--runner',
          'runner-01',
          '--mark-running',
          '--dry-run',
          '--json',
        ],
        { cwd },
      )
      expect(dispatchRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(dispatchRes.stdout).data).toEqual({
        dry_run: true,
        env: 'production',
        method: 'POST',
        path: '/v1/control/cluster/dispatch',
        payload: {
          env: 'production',
          ticket_id: 'TK-404',
          project_id: 'chaos',
          runner_id: 'runner-01',
          mark_running: true,
        },
      })

      // 7. dispatch complete (positional dispatch_id + --dispatch-id alias)
      const completePosRes = await runCli(
        [
          'ops',
          'cluster',
          'dispatch',
          'complete',
          'dsp_123',
          '--status',
          'completed',
          '--note',
          'All checks passed',
          '--env',
          'sandbox',
          '--dry-run',
          '--json',
        ],
        { cwd },
      )
      expect(completePosRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(completePosRes.stdout).data).toEqual({
        dry_run: true,
        env: 'sandbox',
        dispatch_id: 'dsp_123',
        method: 'PATCH',
        path: '/v1/control/cluster/dispatches/dsp_123',
        payload: {
          status: 'completed',
          note: 'All checks passed',
        },
      })

      const completeFlagRes = await runCli(
        [
          'ops',
          'cluster',
          'dispatch',
          'complete',
          '--dispatch-id',
          'dsp_456',
          '--status',
          'failed',
          '--dry-run',
          '--json',
        ],
        { cwd },
      )
      expect(completeFlagRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(completeFlagRes.stdout).data).toEqual({
        dry_run: true,
        env: 'production',
        dispatch_id: 'dsp_456',
        method: 'PATCH',
        path: '/v1/control/cluster/dispatches/dsp_456',
        payload: {
          status: 'failed',
        },
      })

      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('does not auto-inject --project on fleet-wide `ops cluster dispatch` inside a project dir', async () => {
      mkdirSync(join(cwd, '.aisaas'), { recursive: true })
      writeFileSync(join(cwd, '.aisaas', 'profile.yaml'), 'project_id: linked-app\n', 'utf8')

      const res = await runCli(['ops', 'cluster', 'dispatch', '--dry-run', '--json'], { cwd })
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(res.stdout).data).toEqual({
        dry_run: true,
        env: 'production',
        method: 'POST',
        path: '/v1/control/cluster/dispatch',
        payload: { env: 'production' },
      })
    })
  })

  describe('offline AUTH_REQUIRED (exit 4) when credentials missing', () => {
    it('returns AUTH_REQUIRED without making network calls across cluster commands', async () => {
      const fetchMock = vi.fn(async () => {
        throw new Error('network must not be called when credentials are missing')
      })
      vi.stubGlobal('fetch', fetchMock)

      const cases: string[][] = [
        ['ops', 'cluster', 'status', '--json'],
        ['ops', 'cluster', 'register', '--agent-id', 'a1', '--role', 'coder', '--model', 'gemini-carbon-high', '--json'],
        ['ops', 'cluster', 'pause', 'a1', '--json'],
        ['ops', 'cluster', 'resume', 'a1', '--json'],
        ['ops', 'cluster', 'remove', '--env', 'production', 'a1', '--json'],
        ['ops', 'cluster', 'category', 'list', '--json'],
        ['ops', 'cluster', 'category', 'set', 'bug', '--skill', 'aisaaskit-loop-qa', '--json'],
        ['ops', 'cluster', 'dispatch', 'TK-1', '--json'],
        ['ops', 'cluster', 'dispatch', 'complete', 'dsp_1', '--status', 'completed', '--json'],
        ['ops', 'cluster', 'intake', 'Check AngleCue traffic', '--json'],
      ]

      for (const argv of cases) {
        const res = await runCli(argv, { cwd })
        expect(res.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
        const json = JSON.parse(res.stdout)
        expect(json.ok).toBe(false)
        expect(json.error.code).toBe('AUTH_REQUIRED')
        expect(json.error.exit_code).toBe(EXIT_CODES.AWAITING_AUTH)
      }

      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  describe('live local mock HTTP server round-trips', () => {
    it('executes status, register, pause, resume, remove, category list, category set, and dispatch', async () => {
      const { baseUrl, requests } = await startMockClusterServer((req, res) => {
        res.setHeader('Content-Type', 'application/json')
        if (req.method === 'GET' && req.url?.startsWith('/v1/control/cluster/overview')) {
          res.end(
            JSON.stringify({
              kpis: { online_agents: 2, active_dispatches: 1 },
              agents: [{ agent_id: 'coder-01', role: 'coder', status: 'online' }],
              categories: [{ category_key: 'bug', skill_id: 'aisaaskit-loop-qa' }],
              recent_dispatches: [{ ticket_id: 'TK-100', agent_id: 'coder-01', status: 'running' }],
              lifecycle_stages: ['backlog', 'ready', 'in_progress', 'in_review', 'done'],
            }),
          )
          return
        }
        if (req.method === 'POST' && req.url === '/v1/control/cluster/agents/register') {
          const b = req.body as Record<string, unknown>
          res.end(
            JSON.stringify({
              ok: true,
              agent: b,
              agent_id: b.agent_id,
              status: b.status ?? 'online',
            }),
          )
          return
        }
        if (req.method === 'PATCH' && req.url === '/v1/control/cluster/agents/coder-01') {
          const b = req.body as Record<string, unknown>
          res.end(JSON.stringify({ ok: true, agent_id: 'coder-01', status: b.status }))
          return
        }
        if (req.method === 'DELETE' && req.url === '/v1/control/cluster/agents/coder-01') {
          res.end(JSON.stringify({ ok: true, deleted: true, agent_id: 'coder-01' }))
          return
        }
        if (req.method === 'GET' && req.url === '/v1/control/cluster/categories') {
          res.end(
            JSON.stringify({
              categories: [
                {
                  category_key: 'research',
                  skill_id: 'aisaaskit-site-discovery',
                  execution_mode: 'research_analysis',
                },
              ],
            }),
          )
          return
        }
        if (req.method === 'POST' && req.url === '/v1/control/cluster/categories') {
          const b = req.body as Record<string, unknown>
          res.end(JSON.stringify({ ok: true, category: b, category_key: b.category_key, skill_id: b.skill_id }))
          return
        }
        if (req.method === 'POST' && req.url === '/v1/control/cluster/dispatch') {
          const b = req.body as Record<string, unknown>
          res.end(
            JSON.stringify({
              ok: true,
              ticket_id: b.ticket_id ?? 'TK-AUTO',
              agent_id: 'coder-01',
              dispatched: [{ ticket_id: b.ticket_id ?? 'TK-AUTO', agent_id: 'coder-01' }],
            }),
          )
          return
        }
        if (req.method === 'PATCH' && req.url === '/v1/control/cluster/dispatches/dsp_900') {
          const b = req.body as Record<string, unknown>
          res.end(
            JSON.stringify({
              ok: true,
              dispatch: {
                dispatch_id: 'dsp_900',
                status: b.status,
                reason: `matched | ${String(b.note ?? '')}`,
              },
            }),
          )
          return
        }
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not_found' }))
      })

      const authArgs = ['--url', baseUrl, '--token', 'tok_cluster_test', '--json']

      // status
      const statusRes = await runCli(['ops', 'cluster', 'status', ...authArgs], { cwd })
      expect(statusRes.exitCode).toBe(EXIT_CODES.OK)
      const statusJson = CliEnvelopeSchema.parse(JSON.parse(statusRes.stdout))
      expect((statusJson.data as Record<string, unknown>).kpis).toEqual({
        online_agents: 2,
        active_dispatches: 1,
      })

      // register
      const regRes = await runCli(
        [
          'ops',
          'cluster',
          'register',
          '--agent-id',
          'coder-01',
          '--runner',
          'runner-01',
          '--role',
          'coder',
          '--model',
          'gemini-carbon-high',
          '--categories',
          'bug,feature',
          '--skills',
          'aisaaskit-loop-qa',
          '--max-concurrency',
          '2',
          '--priority',
          '90',
          ...authArgs,
        ],
        { cwd },
      )
      expect(regRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(regRes.stdout).data).toMatchObject({
        ok: true,
        agent_id: 'coder-01',
        status: 'online',
      })

      // pause
      const pauseRes = await runCli(['ops', 'cluster', 'pause', 'coder-01', ...authArgs], { cwd })
      expect(pauseRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(pauseRes.stdout).data).toMatchObject({ agent_id: 'coder-01', status: 'paused' })

      // resume
      const resumeRes = await runCli(['ops', 'cluster', 'resume', 'coder-01', ...authArgs], { cwd })
      expect(resumeRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(resumeRes.stdout).data).toMatchObject({ agent_id: 'coder-01', status: 'online' })

      // remove
      const removeRes = await runCli(['ops', 'cluster', 'remove', '--env', 'production', '--yes', 'coder-01', ...authArgs], { cwd })
      expect(removeRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(removeRes.stdout).data).toMatchObject({ deleted: true, agent_id: 'coder-01' })

      // category list
      const catListRes = await runCli(['ops', 'cluster', 'category', 'list', ...authArgs], { cwd })
      expect(catListRes.exitCode).toBe(EXIT_CODES.OK)
      expect((JSON.parse(catListRes.stdout).data as { categories: unknown[] }).categories).toHaveLength(1)

      // category set
      const catSetRes = await runCli(
        [
          'ops',
          'cluster',
          'category',
          'set',
          '--key',
          'bug',
          '--skill',
          'aisaaskit-loop-qa',
          '--mode',
          'scoped_repair',
          '--roles',
          'coder,debugger',
          '--model',
          'gemini-carbon-high',
          '--auto-close',
          'true',
          '--require-review',
          'false',
          '--enabled',
          'true',
          ...authArgs,
        ],
        { cwd },
      )
      expect(catSetRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(catSetRes.stdout).data).toMatchObject({
        ok: true,
        category_key: 'bug',
        skill_id: 'aisaaskit-loop-qa',
      })

      // dispatch (with --runner and --mark-running)
      const dispatchRes = await runCli(
        [
          'ops',
          'cluster',
          'dispatch',
          '--ticket',
          'TK-900',
          '--project',
          'anglecue',
          '--runner',
          'runner-01',
          '--mark-running',
          ...authArgs,
        ],
        { cwd },
      )
      expect(dispatchRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(dispatchRes.stdout).data).toMatchObject({
        ok: true,
        ticket_id: 'TK-900',
        agent_id: 'coder-01',
      })

      // dispatch complete
      const completeRes = await runCli(
        [
          'ops',
          'cluster',
          'dispatch',
          'complete',
          'dsp_900',
          '--status',
          'completed',
          '--note',
          'PR merged and verified',
          ...authArgs,
        ],
        { cwd },
      )
      expect(completeRes.exitCode).toBe(EXIT_CODES.OK)
      expect(JSON.parse(completeRes.stdout).data).toMatchObject({
        ok: true,
        dispatch: {
          dispatch_id: 'dsp_900',
          status: 'completed',
        },
      })

      // Verify wire-level requests & headers (includes PATCH->404->POST fallback on category set)
      expect(requests).toHaveLength(10)
      for (const r of requests) {
        expect(r.headers.authorization).toBe('Bearer tok_cluster_test')
      }
      expect(requests[0].url).toBe('/v1/control/cluster/overview?env=production')
      expect(requests[1].body).toMatchObject({
        agent_id: 'coder-01',
        runner_id: 'runner-01',
        role: 'coder',
        model_profile: 'gemini-carbon-high',
        categories: ['bug', 'feature'],
        skills: ['aisaaskit-loop-qa'],
        max_concurrency: 2,
        priority: 90,
      })
      expect(requests[2].body).toEqual({ status: 'paused' })
      expect(requests[3].body).toEqual({ status: 'online' })
      expect(requests[6].method).toBe('PATCH')
      expect(requests[6].url).toBe('/v1/control/cluster/categories/bug')
      expect(requests[7].method).toBe('POST')
      expect(requests[7].body).toMatchObject({
        category_key: 'bug',
        skill_id: 'aisaaskit-loop-qa',
        execution_mode: 'scoped_repair',
        preferred_roles: ['coder', 'debugger'],
        preferred_model_profile: 'gemini-carbon-high',
        auto_close: true,
        require_review: false,
        enabled: true,
      })
      expect(requests[8].body).toEqual({
        env: 'production',
        ticket_id: 'TK-900',
        project_id: 'anglecue',
        runner_id: 'runner-01',
        mark_running: true,
      })
      expect(requests[9].method).toBe('PATCH')
      expect(requests[9].url).toBe('/v1/control/cluster/dispatches/dsp_900')
      expect(requests[9].body).toEqual({
        status: 'completed',
        note: 'PR merged and verified',
      })
    })

    it('maps HTTP 401/403 cleanly and blocks HTTP redirects', async () => {
      const { baseUrl } = await startMockClusterServer((req, res) => {
        if (req.url?.startsWith('/v1/control/cluster/overview')) {
          res.statusCode = 401
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: 'unauthorized' }))
          return
        }
        if (req.url === '/v1/control/cluster/categories') {
          res.statusCode = 302
          res.setHeader('Location', 'https://evil.example.com/steal')
          res.end()
          return
        }
        res.statusCode = 403
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'forbidden' }))
      })

      const res401 = await runCli(
        ['ops', 'cluster', 'status', '--url', baseUrl, '--token', 'bad', '--json'],
        { cwd },
      )
      expect(res401.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(JSON.parse(res401.stdout).error.code).toBe('AUTH_TOKEN_EXPIRED')

      const res403 = await runCli(
        ['ops', 'cluster', 'dispatch', 'TK-1', '--url', baseUrl, '--token', 'bad', '--json'],
        { cwd },
      )
      expect(res403.exitCode).toBe(EXIT_CODES.FORBIDDEN)
      expect(JSON.parse(res403.stdout).error.code).toBe('FORBIDDEN')

      const resRedirect = await runCli(
        ['ops', 'cluster', 'category', 'list', '--url', baseUrl, '--token', 'tok', '--json'],
        { cwd },
      )
      expect(resRedirect.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
      expect(JSON.parse(resRedirect.stdout).error.code).toBe('DASHBOARD_NETWORK_ERROR')
    })

    it('validates required args on ops cluster dispatch complete', async () => {
      const missingId = await runCli(
        ['ops', 'cluster', 'dispatch', 'complete', '--status', 'completed', '--dry-run', '--json'],
        { cwd },
      )
      expect(missingId.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(missingId.stdout).error.code).toBe('MISSING_DISPATCH_ID')

      const missingStatus = await runCli(
        ['ops', 'cluster', 'dispatch', 'complete', 'dsp_01', '--dry-run', '--json'],
        { cwd },
      )
      expect(missingStatus.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(missingStatus.stdout).error.code).toBe('MISSING_REQUIRED_FLAG')

      const invalidStatus = await runCli(
        ['ops', 'cluster', 'dispatch', 'complete', 'dsp_01', '--status', 'unknown', '--dry-run', '--json'],
        { cwd },
      )
      expect(invalidStatus.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(invalidStatus.stdout).error.code).toBe('INVALID_FLAG_VALUE')
    })
  })
})

describe('ops.cluster.intake CLI command', () => {
  it('supports zero-network --dry-run preview with positional text and all optional flags', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network must not be called during --dry-run')
    })
    vi.stubGlobal('fetch', fetchMock)

    const schemaRes = await runCli(['schema', 'ops.cluster.intake', '--json'], { cwd })
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const intakeSpec = JSON.parse(schemaRes.stdout).data.command as {
      id: string
      path: string[]
      auth: string
      supports: { dryRun: boolean }
      inputSchema: { required: string[]; properties: Record<string, unknown> }
    }
    expect(intakeSpec.id).toBe('ops.cluster.intake')
    expect(intakeSpec.path).toEqual(['ops', 'cluster', 'intake'])
    expect(intakeSpec.auth).toBe('required')
    expect(intakeSpec.supports.dryRun).toBe(true)
    expect(intakeSpec.inputSchema.required).toEqual(['text'])

    // Test boolean flags placed BEFORE positional text to verify argv BOOLEAN_FLAGS parsing
    const dryRes = await runCli(
      [
        'ops',
        'cluster',
        'intake',
        '--no-dispatch',
        '--force-dispatch',
        '--skip-if-chat',
        'Investigate AngleCue 7d traffic drop',
        '--source',
        'feishu',
        '--project-hint',
        'anglecue',
        '--runner',
        'runner-01',
        '--env',
        'sandbox',
        '--dry-run',
        '--json',
      ],
      { cwd },
    )
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(dryRes.stdout).data).toEqual({
      dry_run: true,
      env: 'sandbox',
      method: 'POST',
      path: '/v1/control/cluster/intake',
      payload: {
        text: 'Investigate AngleCue 7d traffic drop',
        source: 'feishu',
        env: 'sandbox',
        auto_dispatch: false,
        project_hint: 'anglecue',
        runner_id: 'runner-01',
        force_dispatch: true,
        skip_if_chat: true,
        dry_run: true,
      },
    })

    // Missing text fails validation
    const missingText = await runCli(
      ['ops', 'cluster', 'intake', '--dry-run', '--json'],
      { cwd },
    )
    expect(missingText.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingText.stdout).error.code).toBe('MISSING_REQUIRED_FLAG')

    // Blank text fails validation
    const blankText = await runCli(
      ['ops', 'cluster', 'intake', '--text', '   ', '--dry-run', '--json'],
      { cwd },
    )
    expect(blankText.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(blankText.stdout).error.code).toBe('MISSING_INTAKE_TEXT')

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('invokes live POST /v1/control/cluster/intake for --preview and handles answer_data, clarify, and dispatch responses', async () => {
    const { baseUrl, requests } = await startMockClusterServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'POST' && req.url === '/v1/control/cluster/intake') {
        const b = req.body as Record<string, unknown>
        const txt = String(b.text ?? '')
        if (b.dry_run === true) {
          res.end(
            JSON.stringify({
              ok: true,
              action: 'preview',
              dry_run: true,
              intent: 'research',
              suggested_project: b.project_hint ?? 'anglecue',
            }),
          )
          return
        }
        if (txt.includes('PV')) {
          res.end(
            JSON.stringify({
              ok: true,
              action: 'answer_data',
              answer: 'AngleCue had 1,420 sessions over the last 7d.',
              metrics: { sessions_7d: 1420 },
            }),
          )
          return
        }
        if (txt.includes('improve')) {
          res.end(
            JSON.stringify({
              ok: true,
              action: 'clarify',
              clarification: {
                question: 'Which project should we optimize?',
                options: ['anglecue', 'dtcshield', 'chaos'],
              },
            }),
          )
          return
        }
        res.end(
          JSON.stringify({
            ok: true,
            action: 'dispatch',
            ticket_id: 'TK-INT-1',
            dispatch: { dispatch_id: 'dsp_int_1', agent_id: 'coder-01', status: 'scheduled' },
          }),
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    const authArgs = ['--url', baseUrl, '--token', 'tok_intake_test', '--json']

    // 1. Live --preview (sends dry_run: true to server)
    const previewRes = await runCli(
      ['ops', 'cluster', 'intake', '--preview', 'Analyze competitor keywords', '--project-hint', 'anglecue', ...authArgs],
      { cwd },
    )
    expect(previewRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(previewRes.stdout).data).toMatchObject({
      ok: true,
      action: 'preview',
      dry_run: true,
      suggested_project: 'anglecue',
    })

    // 2. answer_data response
    const answerRes = await runCli(
      ['ops', 'cluster', 'intake', 'How much PV did AngleCue get?', ...authArgs],
      { cwd },
    )
    expect(answerRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(answerRes.stdout).data).toMatchObject({
      ok: true,
      action: 'answer_data',
      answer: 'AngleCue had 1,420 sessions over the last 7d.',
    })

    // 3. clarify response
    const clarifyRes = await runCli(
      ['ops', 'cluster', 'intake', '--text', 'Please improve SEO', '--source', 'console', ...authArgs],
      { cwd },
    )
    expect(clarifyRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(clarifyRes.stdout).data).toMatchObject({
      ok: true,
      action: 'clarify',
      clarification: {
        question: 'Which project should we optimize?',
      },
    })

    // 4. dispatch response (with --runner and --force-dispatch)
    const dispatchRes = await runCli(
      [
        'ops',
        'cluster',
        'intake',
        'Fix mobile checkout button',
        '--project-hint',
        'dtcshield',
        '--runner',
        'runner-01',
        '--force-dispatch',
        ...authArgs,
      ],
      { cwd },
    )
    expect(dispatchRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(dispatchRes.stdout).data).toMatchObject({
      ok: true,
      action: 'dispatch',
      ticket_id: 'TK-INT-1',
      dispatch: { dispatch_id: 'dsp_int_1', agent_id: 'coder-01', status: 'scheduled' },
    })

    expect(requests).toHaveLength(4)
    expect(requests[0].body).toEqual({
      text: 'Analyze competitor keywords',
      source: 'cli',
      env: 'production',
      auto_dispatch: true,
      project_hint: 'anglecue',
      dry_run: true,
    })
    expect(requests[1].body).toEqual({
      text: 'How much PV did AngleCue get?',
      source: 'cli',
      env: 'production',
      auto_dispatch: true,
    })
    expect(requests[2].body).toEqual({
      text: 'Please improve SEO',
      source: 'console',
      env: 'production',
      auto_dispatch: true,
    })
    expect(requests[3].body).toEqual({
      text: 'Fix mobile checkout button',
      source: 'cli',
      env: 'production',
      auto_dispatch: true,
      project_hint: 'dtcshield',
      runner_id: 'runner-01',
      force_dispatch: true,
    })
  })
})

describe('ops.ticket.update CLI command', () => {
  it('exposes contract via schema and previews PATCH payload in --dry-run without network', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network must not be called during --dry-run')
    })
    vi.stubGlobal('fetch', fetchMock)

    const schemaRes = await runCli(['schema', 'ops.ticket.update', '--json'], { cwd })
    expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
    const schemaCmd = JSON.parse(schemaRes.stdout).data.command as {
      id: string
      path: string[]
      auth: string
      supports: { dryRun: boolean }
      inputSchema: { required: string[]; properties: Record<string, unknown> }
    }
    expect(schemaCmd.id).toBe('ops.ticket.update')
    expect(schemaCmd.path).toEqual(['ops', 'ticket', 'update'])
    expect(schemaCmd.auth).toBe('required')
    expect(schemaCmd.supports.dryRun).toBe(true)
    expect(schemaCmd.inputSchema.required).toEqual(['env'])
    expect(Object.keys(schemaCmd.inputSchema.properties)).toEqual(
      expect.arrayContaining([
        'id',
        'status',
        'note',
        'reason',
        'assignee',
        'priority',
        'env',
        'console-env',
        'url',
        'token',
      ]),
    )

    const dryRunRes = await runCli(
      [
        'ops',
        'ticket',
        'update',
        'TK-500',
        '--status',
        'in_review',
        '--note',
        'Verified fix on staging',
        '--reason',
        'qa_passed',
        '--assignee',
        'reviewer-01',
        '--priority',
        'P1',
        '--env',
        'sandbox',
        '--dry-run',
        '--json',
      ],
      { cwd },
    )
    expect(dryRunRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(dryRunRes.stdout).data).toEqual({
      dry_run: true,
      ticket_id: 'TK-500',
      env: 'sandbox',
      method: 'PATCH',
      path: '/v1/control/tickets/TK-500',
      payload: {
        status: 'in_review',
        note: 'Verified fix on staging',
        reason: 'qa_passed',
        assignee_agent_id: 'reviewer-01',
        priority: 'P1',
      },
    })

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('enforces --env, at least one mutable field, and offline AUTH_REQUIRED', async () => {
    const missingEnv = await runCli(
      ['ops', 'ticket', 'update', 'TK-500', '--status', 'in_progress', '--dry-run', '--json'],
      { cwd },
    )
    expect(missingEnv.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingEnv.stdout).error.code).toBe('MISSING_REQUIRED_ENV')

    const noFields = await runCli(
      ['ops', 'ticket', 'update', 'TK-500', '--env', 'sandbox', '--dry-run', '--json'],
      { cwd },
    )
    expect(noFields.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(noFields.stdout).error.code).toBe('MISSING_UPDATE_FIELDS')

    const missingAuth = await runCli(
      ['ops', 'ticket', 'update', 'TK-500', '--status', 'in_progress', '--env', 'production', '--json'],
      { cwd },
    )
    expect(missingAuth.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(missingAuth.stdout).error.code).toBe('AUTH_REQUIRED')
  })

  it('updates local tickets offline with --env local and sends PATCH /v1/control/tickets/:id remotely', async () => {
    // 1. Local ticket create + update
    const createdLocal = await runCli(
      [
        'ops',
        'ticket',
        'create',
        '--title',
        'Fix mobile nav overflow',
        '--priority',
        'P2',
        '--env',
        'local',
        '--json',
      ],
      { cwd },
    )
    expect(createdLocal.exitCode).toBe(EXIT_CODES.OK)
    const localId = String(JSON.parse(createdLocal.stdout).data.ticket_id)

    const updatedLocal = await runCli(
      [
        'ops',
        'ticket',
        'update',
        '--id',
        localId,
        '--status',
        'in_progress',
        '--assignee',
        'coder-01',
        '--priority',
        'P0',
        '--note',
        'Investigating CSS grid',
        '--env',
        'local',
        '--json',
      ],
      { cwd },
    )
    expect(updatedLocal.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(updatedLocal.stdout).data).toMatchObject({
      source: 'local_state',
      env: 'local',
      ticket_id: localId,
      status: 'in_progress',
      priority: 'P0',
      assignee_agent_id: 'coder-01',
      note: 'Investigating CSS grid',
    })

    // 2. Remote PATCH /v1/control/tickets/:id
    const { baseUrl, requests } = await startMockClusterServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'PATCH' && req.url === '/v1/control/tickets/TK-777') {
        const b = req.body as Record<string, unknown>
        res.end(
          JSON.stringify({
            ok: true,
            ticket: {
              ticket_id: 'TK-777',
              status: b.status,
              priority: b.priority,
              assignee_agent_id: b.assignee_agent_id,
            },
            note_persisted: Boolean(b.note),
          }),
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'ticket_not_found' }))
    })

    const remoteRes = await runCli(
      [
        'ops',
        'ticket',
        'update',
        'TK-777',
        '--status',
        'awaiting_release',
        '--assignee',
        'deployer-01',
        '--priority',
        'P1',
        '--note',
        'Ready to ship',
        '--reason',
        'review_approved',
        '--env',
        'production',
        '--console-env',
        'production',
        '--url',
        baseUrl,
        '--token',
        'tok_ticket_update_test',
        '--json',
      ],
      { cwd },
    )
    expect(remoteRes.exitCode).toBe(EXIT_CODES.OK)
    const remoteEnv = CliEnvelopeSchema.parse(JSON.parse(remoteRes.stdout))
    expect(remoteEnv.data).toMatchObject({
      ok: true,
      ticket: {
        ticket_id: 'TK-777',
        status: 'awaiting_release',
        priority: 'P1',
        assignee_agent_id: 'deployer-01',
      },
      note_persisted: true,
    })

    expect(requests).toHaveLength(1)
    expect(requests[0].method).toBe('PATCH')
    expect(requests[0].url).toBe('/v1/control/tickets/TK-777')
    expect(requests[0].headers.authorization).toBe('Bearer tok_ticket_update_test')
    expect(requests[0].body).toEqual({
      status: 'awaiting_release',
      note: 'Ready to ship',
      reason: 'review_approved',
      assignee_agent_id: 'deployer-01',
      priority: 'P1',
    })
  })
})
