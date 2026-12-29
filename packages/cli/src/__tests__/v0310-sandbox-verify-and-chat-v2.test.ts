import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.3.10 CLI ai sandbox verify, --sandbox-provider & Protocol v2 AgentChat.tsx', () => {
  it('scaffolds Protocol v2-aligned AgentChat.tsx and passes `ai sandbox verify --dir` on --sandbox-provider e2b', async () => {
    const root = makeTempDir('aisaas-v0310-e2b-')
    const appDir = join(root, 'e2b-app')

    const init = await runCli([
      'project',
      'init',
      'E2B Demo',
      '--template',
      'tool-first',
      '--dir',
      appDir,
      '--json',
    ])
    expect(init.exitCode).toBe(EXIT_CODES.OK)

    const add = await runCli([
      'project',
      'add',
      'agent',
      '--with-sandbox',
      '--sandbox-provider',
      'e2b',
      '--dir',
      appDir,
      '--json',
    ])
    expect(add.exitCode).toBe(EXIT_CODES.OK)
    const addData = JSON.parse(add.stdout).data as {
      sandbox_provider: string
      with_sandbox: boolean
    }
    expect(addData.with_sandbox).toBe(true)
    expect(addData.sandbox_provider).toBe('e2b')

    const serverSrc = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
    expect(serverSrc).toContain('createE2BSandboxAdapter')
    expect(serverSrc).toContain('knownSecrets: [e2bKey]')
    expect(serverSrc).toContain('lazySandbox: true')
    expect(serverSrc).toContain('destroySandboxAfterBatch: true')

    const chatSrc = readFileSync(join(appDir, 'web', 'src', 'components', 'AgentChat.tsx'), 'utf8')
    expect(chatSrc).toMatch(/prompt:\s*trimmed/)
    expect(chatSrc).toMatch(/decisions:\s*\{/)
    expect(chatSrc).toContain('editedArgs')
    expect(chatSrc).toContain('tool_approval_requested')
    expect(chatSrc).toContain('text_delta')
    expect(chatSrc).toContain('?dir=outputs')
    expect(chatSrc).toContain('rotateStaleSession({ preserveMessages: true })')
    expect(chatSrc).toContain('markSessionPersisted(nextId)')

    const verify = await runCli(['console', 'ai', 'sandbox', 'verify', '--dir', appDir, '--json'])
    expect(verify.exitCode).toBe(EXIT_CODES.OK)
    const report = JSON.parse(verify.stdout).data as {
      verdict: string
      failed: number
      passed: number
      score_pct: number
    }
    expect(report.verdict).toBe('passed')
    expect(report.failed).toBe(0)
    expect(report.passed).toBeGreaterThanOrEqual(5)
    expect(report.score_pct).toBe(100)
  }, 60_000)

  it('fails closed (EXIT_CODES.GATE_FAILED) when local AgentChat.tsx regresses to legacy fields or drops lazySandbox', async () => {
    const root = makeTempDir('aisaas-v0310-fail-')
    const appDir = join(root, 'broken-app')
    const init = await runCli([
      'project',
      'init',
      'Broken App',
      '--template',
      'tool-first',
      '--dir',
      appDir,
      '--json',
    ])
    expect(init.exitCode).toBe(EXIT_CODES.OK)
    const add = await runCli(['project', 'add', 'agent', '--with-sandbox', '--dir', appDir, '--json'])
    expect(add.exitCode).toBe(EXIT_CODES.OK)

    // Inject two real regressions: remove lazySandbox and regress AgentChat.tsx to legacy body
    const serverPath = join(appDir, 'server', 'agent.ts')
    writeFileSync(
      serverPath,
      readFileSync(serverPath, 'utf8').replace('lazySandbox: true,', ''),
      'utf8',
    )
    const chatPath = join(appDir, 'web', 'src', 'components', 'AgentChat.tsx')
    writeFileSync(chatPath, 'export function AgentChat() { return null }\n', 'utf8')

    const verify = await runCli(['console', 'ai', 'sandbox', 'verify', '--dir', appDir, '--json'])
    expect(verify.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    const report = JSON.parse(verify.stdout).data as {
      verdict: string
      failed: number
      checks: Array<{ id: string; status: string }>
    }
    expect(report.verdict).toBe('failed')
    expect(report.failed).toBeGreaterThanOrEqual(3)
    expect(report.checks.find((c) => c.id === 'L02')?.status).toBe('failed')
    expect(report.checks.find((c) => c.id === 'L04')?.status).toBe('failed')
    expect(report.checks.find((c) => c.id === 'L05')?.status).toBe('failed')
  }, 60_000)

  it('probes live HTTP sandbox runner and deployed app endpoints via --sandbox-url and --app-url', async () => {
    const expectedKey = 'test-runner-key-xyz'
    const files = new Map<string, string>()

    const sandboxServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '/'
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}

      if (url === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            version: '0.3.9',
            isolation: 'bwrap',
            multiTenantSafe: false,
            limits: { disableNetwork: true, maxConcurrentExecs: 8 },
          }),
        )
        return
      }
      if (req.headers.authorization !== `Bearer ${expectedKey}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Unauthorized' }))
        return
      }
      if (url.endsWith('/files/read')) {
        const p = String(body.path ?? '')
        if (p.includes('..')) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Path traversal forbidden' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ content: files.get(p) ?? '', encoding: body.encoding ?? 'utf8' }))
        return
      }
      if (url.endsWith('/files/write')) {
        files.set(String(body.path ?? ''), String(body.content ?? ''))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (url.endsWith('/exec/stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          'event: stdout\ndata: {"chunk":"out-ok\\n"}\n\n' +
            'event: stderr\ndata: {"chunk":"err-ok\\n"}\n\n' +
            'event: exit\ndata: {"exitCode":0}\n\n',
        )
        return
      }
      if (url.endsWith('/exec')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ exitCode: 0, stdout: 'NET_BLOCKED\n', stderr: '' }))
        return
      }
      if (url.endsWith('/destroy')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const appFiles = new Map<string, { actor: string; content: string }>()
    const appServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const actor = String(req.headers['x-visitor-id'] ?? 'anon')
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}

      if (url.pathname === '/api/agent/sessions' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, sessions: [] }))
        return
      }
      if (url.pathname === '/api/agent/chat' && req.method === 'POST') {
        if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'prompt required' }))
          return
        }
      }
      if (url.pathname === '/api/agent/approve' && req.method === 'POST') {
        if (!body.decisions || typeof body.decisions !== 'object') {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'decisions required' }))
          return
        }
      }
      if (url.pathname === '/api/agent/files' && req.method === 'POST') {
        const list = (body.files ?? []) as Array<{ filename: string; content: string }>
        const item = list[0]!
        const path = `uploads/${item.filename}`
        appFiles.set(path, { actor, content: item.content })
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, files: [{ path, name: item.filename }] }))
        return
      }
      if (url.pathname === '/api/agent/files' && req.method === 'GET') {
        const list = [...appFiles.entries()]
          .filter(([, v]) => v.actor === actor)
          .map(([path]) => ({ path }))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, files: list }))
        return
      }
      if (url.pathname === '/api/agent/files/download' && req.method === 'GET') {
        const path = url.searchParams.get('path') ?? ''
        const found = appFiles.get(path)
        if (!found || found.actor !== actor) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false }))
          return
        }
        res.writeHead(200, {
          'content-type': 'text/plain',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        })
        res.end(found.content)
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((r) => sandboxServer.listen(0, '127.0.0.1', r))
    await new Promise<void>((r) => appServer.listen(0, '127.0.0.1', r))
    const sbxPort = (sandboxServer.address() as AddressInfo).port
    const appPort = (appServer.address() as AddressInfo).port

    try {
      const verify = await runCli([
        'console', 'ai',
        'sandbox',
        'verify',
        '--sandbox-url',
        `http://127.0.0.1:${sbxPort}`,
        '--api-key',
        expectedKey,
        '--app-url',
        `http://127.0.0.1:${appPort}`,
        '--json',
      ])
      expect(verify.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(verify.stdout).data as {
        modes: string[]
        verdict: string
        passed: number
        failed: number
        score_pct: number
      }
      expect(data.modes).toEqual(['sandbox', 'app'])
      expect(data.verdict).toBe('passed')
      expect(data.failed).toBe(0)
      expect(data.passed).toBe(10)
      expect(data.score_pct).toBe(100)
    } finally {
      await new Promise<void>((r) => sandboxServer.close(() => r()))
      await new Promise<void>((r) => appServer.close(() => r()))
    }
  })

  it('registers ai.sandbox.verify cleanly in `schema` with full CommandSpec metadata', async () => {
    const schema = await runCli(['schema', 'console ai', 'sandbox', 'verify', '--json'])
    expect(schema.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(schema.stdout).data as {
      id?: string
      command?: { id?: string; auth?: string; examples?: string[] }
      spec?: { id?: string; auth?: string; examples?: string[] }
    }
    const spec = parsed.command ?? parsed.spec ?? parsed
    expect(spec.id).toBe('console.ai.sandbox.verify')
  })
})
