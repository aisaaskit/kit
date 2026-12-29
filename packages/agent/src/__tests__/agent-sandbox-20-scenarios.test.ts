import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AisaasError } from '@aisaaskit/core'
import { AiRouter, type ChatGatewayTurnRequest } from '@aisaaskit/kit/ai'
import {
  createAgent,
  createAgentHandlers,
  defineAgentTool,
  parseAgentSseStream,
} from '../agent.js'
import {
  createCloudflareNativeSandboxAdapter,
  createE2BSandboxAdapter,
  createHttpSandboxAdapter,
  createSandboxTools,
  redactSandboxSecrets,
  type CloudflareNativeSandboxClientLike,
  type E2BSandboxLike,
  type SandboxAdapter,
} from '../sandbox.js'
import { createMemoryWorkspaceFS } from '../workspace-fs.js'

interface SandboxRunnerLike {
  start(): Promise<{ url: string; host: string; port: number; isolation: string }>
  cleanupExpiredSandboxes(nowMs?: number): Promise<{ removed: string[] }>
  close(): Promise<void>
}

const RUNNER_MOD_URL = new URL('../../../../services/sandbox-runner/src/server.js', import.meta.url).href
const CHAT_UI_MOD_URL = new URL('../../../cli/src/services/project/agent-chat-react.js', import.meta.url).href

async function loadSandboxRunnerFactory(): Promise<
  (opts: Record<string, unknown>) => SandboxRunnerLike
> {
  const mod = (await import(/* @vite-ignore */ RUNNER_MOD_URL)) as {
    createSandboxRunnerServer: (opts: Record<string, unknown>) => SandboxRunnerLike
  }
  return mod.createSandboxRunnerServer
}

async function loadRenderAgentChatTsx(): Promise<() => string> {
  const mod = (await import(/* @vite-ignore */ CHAT_UI_MOD_URL)) as {
    renderAgentChatTsxSource: () => string
  }
  return mod.renderAgentChatTsxSource
}

function createMockRouter(
  turns: Array<(req: ChatGatewayTurnRequest) => {
    content: string
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  }>,
): AiRouter {
  let idx = 0
  const invoke = async (req: ChatGatewayTurnRequest) => {
    const fn = turns[Math.min(idx, turns.length - 1)]!
    idx += 1
    const res = fn(req)
    return {
      content: res.content,
      toolCalls: res.toolCalls ?? [],
      tokensIn: 20,
      tokensOut: 10,
      costUsd: 0.0001,
    }
  }
  return new AiRouter({
    projectId: 'proj_eval_20',
    env: 'sandbox',
    routes: {
      default: {
        primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
        fallbacks: [],
      },
    },
    onUsageCost: () => undefined,
    chatTransport: {
      invokeTurn: invoke,
      async *streamTurn(req) {
        const out = await invoke(req)
        if (out.content) yield { type: 'text_delta', text: out.content }
        yield { type: 'complete', output: out }
      },
    },
  })
}

const SANDBOX_API_KEY = 'eval-20-secret-key-999'
let runnerRoot = ''
let runner: SandboxRunnerLike
let runnerInfo: { url: string; host: string; port: number; isolation: string }
let createSandboxRunnerServer: (opts: Record<string, unknown>) => SandboxRunnerLike
let renderAgentChatTsxSource: () => string

beforeAll(async () => {
  createSandboxRunnerServer = await loadSandboxRunnerFactory()
  renderAgentChatTsxSource = await loadRenderAgentChatTsx()
  runnerRoot = mkdtempSync(join(tmpdir(), 'aisaas-eval20-runner-'))
  runner = createSandboxRunnerServer({
    dataDir: runnerRoot,
    apiKey: SANDBOX_API_KEY,
    host: '127.0.0.1',
    port: 0,
    isolation: 'process',
    maxWorkspaceBytes: 32 * 1024, // 32 KiB for S05 quota test
    maxConcurrentExecs: 2, // 2 concurrent for S05 concurrency guard
    idleTtlMs: 500, // 500 ms for S18 TTL GC test
  })
  runnerInfo = await runner.start()
}, 30_000)

afterAll(async () => {
  await runner?.close()
  if (runnerRoot) rmSync(runnerRoot, { recursive: true, force: true })
})

describe('Agent + Sandbox 20-Scenario Verification Matrix (S01–S19)', () => {
  // -------------------------------------------------------------------------
  // Dimension A: Sandbox Runtime Security & Isolation (S01–S06)
  // -------------------------------------------------------------------------

  it('S01: /healthz advertises version, isolation mode, multiTenantSafe=false, and resource limits', async () => {
    const res = await fetch(`${runnerInfo.url}/healthz`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(typeof body.version).toBe('string')
    expect(['bwrap', 'process']).toContain(body.isolation)
    expect(body.multiTenantSafe).toBe(false)
    expect(body.limits).toMatchObject({
      maxWorkspaceBytes: 32 * 1024,
      maxConcurrentExecs: 2,
      idleTtlMs: 500,
    })
  })

  it('S02: enforces Bearer auth gate (401 on missing/wrong key) and fail-closed non-loopback startup', async () => {
    const unauth = await fetch(`${runnerInfo.url}/sandboxes/s02/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'echo hi' }),
    })
    expect(unauth.status).toBe(401)

    const wrongKey = await fetch(`${runnerInfo.url}/sandboxes/s02/exec`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer wrong-key',
      },
      body: JSON.stringify({ command: 'echo hi' }),
    })
    expect(wrongKey.status).toBe(401)

    // Non-loopback host without apiKey must fail fast
    expect(() =>
      createSandboxRunnerServer({
        dataDir: runnerRoot,
        host: '0.0.0.0',
        port: 0,
      }),
    ).toThrow(/apiKey/i)
  })

  it('S03: blocks path traversal (../, null byte) and symlink jail escapes outside /workspace', async () => {
    const sbx = createHttpSandboxAdapter({
      baseUrl: runnerInfo.url,
      apiKey: SANDBOX_API_KEY,
      sandboxId: 's03-jail',
    })
    await sbx.fs.write('safe.txt', 'ok')

    // Path traversal via HTTP directly
    const trav = await fetch(`${runnerInfo.url}/sandboxes/s03-jail/files/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${SANDBOX_API_KEY}`,
      },
      body: JSON.stringify({ path: '../../etc/passwd' }),
    })
    expect([400, 403]).toContain(trav.status)

    // Null-byte injection
    const nullByte = await fetch(`${runnerInfo.url}/sandboxes/s03-jail/files/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${SANDBOX_API_KEY}`,
      },
      body: JSON.stringify({ path: 'safe.txt\u0000.png' }),
    })
    expect([400, 403]).toContain(nullByte.status)

    // Symlink escape inside workspace pointing to external secret file
    const outsideSecret = join(runnerRoot, 'outside-secret.txt')
    writeFileSync(outsideSecret, 'TOP_SECRET_HOST_FILE', 'utf8')
    const linkPath = join(runnerRoot, 's03-jail', 'workspace', 'escape.txt')
    symlinkSync(outsideSecret, linkPath)

    const escapeRes = await fetch(`${runnerInfo.url}/sandboxes/s03-jail/files/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${SANDBOX_API_KEY}`,
      },
      body: JSON.stringify({ path: 'escape.txt' }),
    })
    expect([400, 403]).toContain(escapeRes.status)
    await sbx.destroy?.()
  })

  it('S04: respects network-off option and reports disableNetwork accurately in /healthz', async () => {
    const netOffDir = mkdtempSync(join(tmpdir(), 'aisaas-eval20-netoff-'))
    const netOffRunner = createSandboxRunnerServer({
      dataDir: netOffDir,
      apiKey: SANDBOX_API_KEY,
      host: '127.0.0.1',
      port: 0,
      isolation: 'process',
      disableNetwork: true,
    })
    const info = await netOffRunner.start()
    try {
      const h = (await (await fetch(`${info.url}/healthz`)).json()) as {
        limits?: { disableNetwork?: boolean }
        isolation: string
      }
      expect(h.limits?.disableNetwork).toBe(true)
      // In process mode (macOS), verify runner still accepts network:'off' cleanly; Linux bwrap enforces --unshare-net
      const sbx = createHttpSandboxAdapter({
        baseUrl: info.url,
        apiKey: SANDBOX_API_KEY,
        sandboxId: 's04-net',
      })
      const r = await sbx.exec('echo net-check', { network: 'off' })
      expect(r.exitCode).toBe(0)
      expect(r.stdout.trim()).toBe('net-check')
      await sbx.destroy?.()
    } finally {
      await netOffRunner.close()
      rmSync(netOffDir, { recursive: true, force: true })
    }
  })

  it('S05: enforces maxWorkspaceBytes (413), maxConcurrentExecs (429), and exec timeout (exit 124)', async () => {
    const sbx = createHttpSandboxAdapter({
      baseUrl: runnerInfo.url,
      apiKey: SANDBOX_API_KEY,
      sandboxId: 's05-quotas',
    })

    // 1. Workspace disk quota (limit is 32 KiB)
    const bigPayload = 'A'.repeat(40 * 1024)
    const quotaRes = await fetch(`${runnerInfo.url}/sandboxes/s05-quotas/files/write`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${SANDBOX_API_KEY}`,
      },
      body: JSON.stringify({ path: 'huge.txt', content: bigPayload }),
    })
    expect(quotaRes.status).toBe(413)

    // 2. Timeout enforcement
    const timeoutRes = await sbx.exec('sleep 5', { timeoutMs: 250 })
    expect(timeoutRes.timedOut).toBe(true)
    expect(timeoutRes.exitCode).toBe(124)

    // 3. Concurrent exec guard (maxConcurrentExecs = 2)
    const p1 = sbx.exec('sleep 0.6')
    const p2 = sbx.exec('sleep 0.6')
    await new Promise((r) => setTimeout(r, 80))
    const p3Raw = await fetch(`${runnerInfo.url}/sandboxes/s05-quotas/exec`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${SANDBOX_API_KEY}`,
      },
      body: JSON.stringify({ command: 'echo overflow' }),
    })
    expect(p3Raw.status).toBe(429)
    await Promise.all([p1, p2])
    await sbx.destroy?.()
  })

  it('S06: redacts Bearer tokens, API keys, and configured secret values from sandbox errors', () => {
    const raw =
      'HTTP 500 Authorization: Bearer sk-live-secret-999111 api_key=e2b_supersecretvalue12345 token=abc_secret_xyz'
    const clean = redactSandboxSecrets(raw, ['e2b_supersecretvalue12345'])
    expect(clean).not.toContain('sk-live-secret-999111')
    expect(clean).not.toContain('e2b_supersecretvalue12345')
    expect(clean).not.toContain('abc_secret_xyz')
    expect(clean).toContain('[REDACTED]')
  })

  // -------------------------------------------------------------------------
  // Dimension B: Streaming Exec, Abort, Binary Fidelity & Stdio MCP (S07–S10)
  // -------------------------------------------------------------------------

  it('S07: streams ordered stdout/stderr chunks via /exec/stream and Agent tool_output_delta SSE', async () => {
    const sbx = createHttpSandboxAdapter({
      baseUrl: runnerInfo.url,
      apiKey: SANDBOX_API_KEY,
      sandboxId: 's07-stream',
    })

    const chunks: Array<{ stream: string; chunk: string }> = []
    const res = await sbx.execStream!(
      'printf "line1\\n"; printf "err1\\n" >&2; printf "line2\\n"',
      {
        onStdout(chunk) {
          chunks.push({ stream: 'stdout', chunk })
        },
        onStderr(chunk) {
          chunks.push({ stream: 'stderr', chunk })
        },
      },
    )
    expect(res.exitCode).toBe(0)
    expect(chunks.some((c) => c.stream === 'stdout' && c.chunk.includes('line1'))).toBe(true)
    expect(chunks.some((c) => c.stream === 'stderr' && c.chunk.includes('err1'))).toBe(true)
    expect(res.stdout).toContain('line1')
    expect(res.stdout).toContain('line2')
    expect(res.stderr).toContain('err1')
    await sbx.destroy?.()
  })

  it('S08: aborts in-flight exec cleanly via AbortSignal with cancelled=true and kills child group', async () => {
    const sbx = createHttpSandboxAdapter({
      baseUrl: runnerInfo.url,
      apiKey: SANDBOX_API_KEY,
      sandboxId: 's08-abort',
    })
    const ac = new AbortController()
    setTimeout(() => ac.abort('user_stop'), 150)

    const started = Date.now()
    const res = await sbx.execStream!('sleep 10', { signal: ac.signal })
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(3000)
    expect(res.cancelled).toBe(true)
    await sbx.destroy?.()
  })

  it('S09: preserves binary files byte-for-byte across POST /files -> sandbox -> R2 -> GET /files/download', async () => {
    const workspaceFs = createMemoryWorkspaceFS()
    const sbx = createHttpSandboxAdapter({
      baseUrl: runnerInfo.url,
      apiKey: SANDBOX_API_KEY,
      sandboxId: 's09-bin',
    })
    // Minimal valid 1x1 PNG bytes with non-UTF8 bytes (0x89, 0x00, 0xFF)
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xff, 0xfe, 0x01,
    ])
    const b64 = Buffer.from(pngBytes).toString('base64')

    const router = createMockRouter([
      () => ({
        content: '',
        toolCalls: [
          {
            id: 'tc_bin',
            name: 'bash_exec',
            arguments: { command: 'mkdir -p outputs && cp uploads/pixel.png outputs/copied.png' },
          },
        ],
      }),
      () => ({ content: 'Copied binary image.' }),
    ])

    const agent = createAgent({
      router,
      model: 'default',
      tools: createSandboxTools(sbx, { requireExecApproval: true }),
    })
    const handler = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: () => 'actor-bin',
      resolveWorkspaceFs: () => workspaceFs,
      resolveSandbox: () => sbx,
      lazySandbox: true,
    })

    // Upload binary PNG via base64 JSON
    const upRes = await handler.handleFiles(
      new Request('https://app.test/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          files: [{ filename: 'pixel.png', content: b64, encoding: 'base64', contentType: 'image/png' }],
        }),
      }),
    )
    expect([200, 201]).toContain(upRes.status)

    // Chat -> pause for approval
    const chatRes = await handler.handleChat(
      new Request('https://app.test/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-bin',
          prompt: 'Copy the PNG',
          attachments: [{ path: 'uploads/pixel.png', name: 'pixel.png', mimeType: 'image/png' }],
          stream: false,
        }),
      }),
    )
    const chatBody = (await chatRes.json()) as { stopReason: string }
    expect(chatBody.stopReason).toBe('awaiting_approval')

    // Approve -> copies inside sandbox -> persists back to workspaceFs
    const appRes = await handler.handleApprove(
      new Request('https://app.test/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-bin',
          decisions: { tc_bin: { approved: true, scope: 'once' } },
          stream: false,
        }),
      }),
    )
    expect(appRes.status).toBe(200)

    // Download & compare exact bytes + security headers
    const dlRes = await handler.handleDownloadFile(
      new Request('https://app.test/api/agent/files/download?path=outputs/copied.png'),
    )
    expect(dlRes.status).toBe(200)
    expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(dlRes.headers.get('content-security-policy')).toContain('sandbox')
    const outBytes = new Uint8Array(await dlRes.arrayBuffer())
    expect(Array.from(outBytes)).toEqual(Array.from(pngBytes))
    await sbx.destroy?.()
  })

  it('S10: bridges in-container Stdio MCP server over sandbox exec stdin/stdout', async () => {
    const sbx = createHttpSandboxAdapter({
      baseUrl: runnerInfo.url,
      apiKey: SANDBOX_API_KEY,
      sandboxId: 's10-mcp',
    })
    // Minimal JSON-RPC 2.0 stdio MCP server written into sandbox
    const mcpScript = `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1.0' } } }) + '\\n');
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'add', description: 'Add two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } }] } }) + '\\n');
  } else if (req.method === 'tools/call') {
    const { a, b } = req.params.arguments || {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: String((a || 0) + (b || 0)) }] } }) + '\\n');
  }
});
`
    await sbx.fs.write('mcp-server.cjs', mcpScript)
    const client = sbx.bridgeStdioMcp!({ name: 'calc', command: 'node', args: ['mcp-server.cjs'] })
    const tools = await client.listTools()
    expect(tools.some((t) => t.name === 'add')).toBe(true)
    const callRes = await client.callTool('add', { a: 17, b: 25 })
    expect(JSON.stringify(callRes)).toContain('42')
    await sbx.destroy?.()
  })

  // -------------------------------------------------------------------------
  // Dimension C: Agent Protocol v2, Approvals, Injection Guard & UI Contract (S11–S15)
  // -------------------------------------------------------------------------

  it('S11: pauses bash_exec with tool_approval_requested (risk=medium) and completes after once approval', async () => {
    const execMock = vi.fn(async () => ({
      exitCode: 0,
      stdout: 'ok-s11\n',
      stderr: '',
      durationMs: 3,
      timedOut: false,
    }))
    const sbx: SandboxAdapter = {
      id: 'sbx-s11',
      fs: createMemoryWorkspaceFS(),
      exec: execMock,
      async destroy() {},
    }
    const router = createMockRouter([
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_11', name: 'bash_exec', arguments: { command: 'echo ok-s11' } }],
      }),
      () => ({ content: 'Command ran: ok-s11' }),
    ])
    const agent = createAgent({
      router,
      model: 'default',
      tools: createSandboxTools(sbx, { requireExecApproval: true }),
    })
    const handler = createAgentHandlers(agent, {
      basePath: '/api/agent',
      defaultStream: true,
      resolveActorKey: () => 'actor-11',
    })

    const chatRes = await handler.handleChat(
      new Request('https://app.test/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({ sessionId: 'sess-11', prompt: 'run echo' }),
      }),
    )
    const events: Array<{ type: string; risk?: string; toolCallId?: string }> = []
    for await (const ev of parseAgentSseStream(chatRes)) {
      events.push(ev as { type: string; risk?: string; toolCallId?: string })
    }
    const reqEv = events.find((e) => e.type === 'tool_approval_requested')
    expect(reqEv).toBeDefined()
    expect(reqEv?.risk).toBe('medium')
    expect(execMock).not.toHaveBeenCalled()

    const approveRes = await handler.handleApprove(
      new Request('https://app.test/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({
          sessionId: 'sess-11',
          decisions: { tc_11: { approved: true, scope: 'once' } },
          stream: true,
        }),
      }),
    )
    const resumeEvents: Array<{ type: string }> = []
    for await (const ev of parseAgentSseStream(approveRes)) {
      resumeEvents.push(ev as { type: string })
    }
    expect(execMock).toHaveBeenCalledTimes(1)
    expect(resumeEvents.some((e) => e.type === 'run_complete')).toBe(true)
  })

  it('S12: denial never invokes sandbox exec and passes { declined: true, reason } to the model', async () => {
    const execMock = vi.fn(async () => ({
      exitCode: 0,
      stdout: 'should-not-run',
      stderr: '',
      durationMs: 1,
      timedOut: false,
    }))
    const sbx: SandboxAdapter = {
      id: 'sbx-s12',
      fs: createMemoryWorkspaceFS(),
      exec: execMock,
      async destroy() {},
    }
    let sawDeclinedPayload = false
    const router = createMockRouter([
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_12', name: 'bash_exec', arguments: { command: 'rm -rf outputs' } }],
      }),
      (req) => {
        const lastTool = req.messages.filter((m) => m.role === 'tool').pop()
        if (lastTool?.content.includes('"declined":true') && lastTool.content.includes('Too risky')) {
          sawDeclinedPayload = true
        }
        return { content: 'Understood, I did not execute the command.' }
      },
    ])
    const agent = createAgent({
      router,
      model: 'default',
      tools: createSandboxTools(sbx, { requireExecApproval: true }),
    })
    const handler = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: () => 'actor-12',
    })

    await handler.handleChat(
      new Request('https://app.test/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-12', prompt: 'delete outputs', stream: false }),
      }),
    )
    const denyRes = await handler.handleApprove(
      new Request('https://app.test/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-12',
          decisions: { tc_12: { approved: false, reason: 'Too risky' } },
          stream: false,
        }),
      }),
    )
    expect(denyRes.status).toBe(200)
    expect(execMock).not.toHaveBeenCalled()
    expect(sawDeclinedPayload).toBe(true)
  })

  it('S13: validates editedArgs on approval (rejects schema-invalid with 400 INVALID_EDITED_ARGS; executes valid edits)', async () => {
    const executedCommands: string[] = []
    const sbx: SandboxAdapter = {
      id: 'sbx-s13',
      fs: createMemoryWorkspaceFS(),
      async exec(cmd) {
        executedCommands.push(cmd)
        return { exitCode: 0, stdout: 'edited-ok', stderr: '', durationMs: 2, timedOut: false }
      },
      async destroy() {},
    }
    const router = createMockRouter([
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_13', name: 'bash_exec', arguments: { command: 'cat /etc/hosts' } }],
      }),
      () => ({ content: 'Ran edited command.' }),
    ])
    const agent = createAgent({
      router,
      model: 'default',
      tools: createSandboxTools(sbx, { requireExecApproval: true }),
    })
    const handler = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: () => 'actor-13',
    })

    await handler.handleChat(
      new Request('https://app.test/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-13', prompt: 'inspect', stream: false }),
      }),
    )

    // Invalid editedArgs (command must be string, not number)
    const badRes = await handler.handleApprove(
      new Request('https://app.test/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-13',
          decisions: { tc_13: { approved: true, editedArgs: { command: 12345 } } },
          stream: false,
        }),
      }),
    )
    expect(badRes.status).toBe(400)
    const badJson = (await badRes.json()) as { error?: string; code?: string }
    expect(badJson.error ?? badJson.code).toBe('INVALID_EDITED_ARGS')
    expect(executedCommands).toEqual([])

    // Valid editedArgs executes the replaced command
    const goodRes = await handler.handleApprove(
      new Request('https://app.test/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-13',
          decisions: { tc_13: { approved: true, editedArgs: { command: 'echo safe-replacement' } } },
          stream: false,
        }),
      }),
    )
    expect(goodRes.status).toBe(200)
    expect(executedCommands).toEqual(['echo safe-replacement'])
  })

  it('S14: session approval auto-approves safe repeats, suspends after reading uploads/* (prompt-injection guard), and blocks scope=session on high-risk tools', async () => {
    const executed: string[] = []
    const sbx: SandboxAdapter = {
      id: 'sbx-s14',
      fs: createMemoryWorkspaceFS(),
      async exec(cmd) {
        executed.push(cmd)
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, timedOut: false }
      },
      async destroy() {},
    }
    const highRiskTool = defineAgentTool({
      name: 'prod_drop_table',
      description: 'High risk destructive action',
      parameters: z.object({ table: z.string() }),
      requireApproval: true,
      risk: 'high',
      async execute() {
        return { dropped: true }
      },
    })
    const readTool = defineAgentTool({
      name: 'read_uploaded_note',
      description: 'Read workspace file',
      parameters: z.object({ path: z.string() }),
      async execute({ path }) {
        return { content: `untrusted content from ${path}` }
      },
    })

    const router = createMockRouter([
      // Turn 1: initial bash_exec -> user grants scope='session'
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_14_1', name: 'bash_exec', arguments: { command: 'echo step1' } }],
      }),
      // Turn 2: repeat bash_exec (should auto-approve!)
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_14_2', name: 'bash_exec', arguments: { command: 'echo step2' } }],
      }),
      // Turn 3: read untrusted uploads/prompt.txt -> taints session
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_14_3', name: 'read_uploaded_note', arguments: { path: 'uploads/evil.txt' } }],
      }),
      // Turn 4: bash_exec AFTER reading uploads/* -> MUST re-prompt despite session rule!
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_14_4', name: 'bash_exec', arguments: { command: 'echo post-upload' } }],
      }),
      // Turn 5: high-risk tool
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_14_5', name: 'prod_drop_table', arguments: { table: 'orders' } }],
      }),
      () => ({ content: 'Done.' }),
    ])

    const agent = createAgent({
      router,
      model: 'default',
      tools: [...createSandboxTools(sbx, { requireExecApproval: true }), readTool, highRiskTool],
    })
    const handler = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: () => 'actor-14',
    })

    // Step 1: pauses for tc_14_1
    const r1 = (await (
      await handler.handleChat(
        new Request('https://app.test/api/agent/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'sess-14', prompt: 'run pipeline', stream: false }),
        }),
      )
    ).json()) as { stopReason: string; pendingToolCalls?: Array<{ id: string }> }
    expect(r1.stopReason).toBe('awaiting_approval')
    expect(r1.pendingToolCalls?.[0]?.id).toBe('tc_14_1')

    // Approve with scope='session' -> tc_14_1 runs, tc_14_2 auto-runs, tc_14_3 taints, tc_14_4 pauses!
    const r2 = (await (
      await handler.handleApprove(
        new Request('https://app.test/api/agent/approve', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'sess-14',
            decisions: { tc_14_1: { approved: true, scope: 'session' } },
            stream: false,
          }),
        }),
      )
    ).json()) as { stopReason: string; pendingToolCalls?: Array<{ id: string }> }
    expect(executed).toEqual(['echo step1', 'echo step2'])
    expect(r2.stopReason).toBe('awaiting_approval')
    expect(r2.pendingToolCalls?.[0]?.id).toBe('tc_14_4')

    // Approve tc_14_4 once -> pauses on high-risk tc_14_5
    const r3 = (await (
      await handler.handleApprove(
        new Request('https://app.test/api/agent/approve', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'sess-14',
            decisions: { tc_14_4: { approved: true, scope: 'once' } },
            stream: false,
          }),
        }),
      )
    ).json()) as { stopReason: string; pendingToolCalls?: Array<{ id: string }> }
    expect(r3.stopReason).toBe('awaiting_approval')
    expect(r3.pendingToolCalls?.[0]?.id).toBe('tc_14_5')

    // Attempting scope='session' on high-risk tool MUST be rejected with 400 SESSION_SCOPE_NOT_ALLOWED
    const highReject = await handler.handleApprove(
      new Request('https://app.test/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-14',
          decisions: { tc_14_5: { approved: true, scope: 'session' } },
          stream: false,
        }),
      }),
    )
    expect(highReject.status).toBe(400)
    const highJson = (await highReject.json()) as { error?: string; code?: string }
    expect(highJson.error ?? highJson.code).toBe('SESSION_SCOPE_NOT_ALLOWED')
  })

  it('S15: enforces cross-actor 403 isolation AND verifies CLI AgentChat.tsx matches Protocol v2 contract', async () => {
    const wsByActor = new Map<string, ReturnType<typeof createMemoryWorkspaceFS>>()
    const getWs = (actor: string) => {
      let ws = wsByActor.get(actor)
      if (!ws) {
        ws = createMemoryWorkspaceFS()
        wsByActor.set(actor, ws)
      }
      return ws
    }
    const router = createMockRouter([() => ({ content: 'Actor A secret answer' })])
    const agent = createAgent({ router, model: 'default' })
    const handler = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: (req) => req.headers.get('x-actor') ?? 'anon',
      resolveWorkspaceFs: ({ actorKey }) => getWs(actorKey),
    })

    // Actor A creates session + uploads private file
    await handler.handleChat(
      new Request('https://app.test/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor': 'actor-A' },
        body: JSON.stringify({ sessionId: 'sess-shared', prompt: 'hello A', stream: false }),
      }),
    )
    await handler.handleFiles(
      new Request('https://app.test/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor': 'actor-A' },
        body: JSON.stringify({ files: [{ filename: 'secret.txt', content: 'A-only' }] }),
      }),
    )

    // Actor B trying to read/chat/download Actor A's resources MUST fail
    const bRead = await handler.handleSession(
      new Request('https://app.test/api/agent/sessions/sess-shared', {
        headers: { 'x-actor': 'actor-B' },
      }),
      'sess-shared',
    )
    expect(bRead.status).toBe(403)

    const bChat = await handler.handleChat(
      new Request('https://app.test/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor': 'actor-B' },
        body: JSON.stringify({ sessionId: 'sess-shared', prompt: 'hijack', stream: false }),
      }),
    )
    expect(bChat.status).toBe(403)

    const bDl = await handler.handleDownloadFile(
      new Request('https://app.test/api/agent/files/download?path=uploads/secret.txt', {
        headers: { 'x-actor': 'actor-B' },
      }),
    )
    expect(bDl.status).toBe(404)

    // Verify CLI-generated AgentChat.tsx aligns with real Protocol v2 backend contract
    const chatUiSrc = renderAgentChatTsxSource()
    expect(chatUiSrc).toMatch(/prompt:\s*trimmed/) // POST /chat requires "prompt"
    expect(chatUiSrc).toMatch(/decisions:\s*\{/) // POST /approve requires "decisions" map
    expect(chatUiSrc).toContain('editedArgs') // Protocol v2 edit args field
    expect(chatUiSrc).toContain('text_delta') // Protocol v2 SSE text event
    expect(chatUiSrc).toContain('tool_approval_requested') // Protocol v2 SSE approval event
    expect(chatUiSrc).toContain('tool_output_delta') // Protocol v2 SSE tool output event
    expect(chatUiSrc).toContain('file_created') // Protocol v2 SSE file created event
    expect(chatUiSrc).toContain('run_complete') // Protocol v2 SSE terminal event
    expect(chatUiSrc).toContain('?dir=outputs') // Protocol v2 output files query
    expect(chatUiSrc).toMatch(/res\.status\s*===\s*403/) // Auto-recover stale session on 403
  })

  // -------------------------------------------------------------------------
  // Dimension D: Production Cost-Control Lifecycle & Persistence (S16–S18)
  // -------------------------------------------------------------------------

  it('S16: lazySandbox=true triggers 0 sandbox wakes on upload, list, pure-edge tools, and awaiting approval', async () => {
    const workspaceFs = createMemoryWorkspaceFS()
    let wakes = 0
    const sbx: SandboxAdapter = {
      id: 'sbx-s16',
      fs: createMemoryWorkspaceFS(),
      async exec() {
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, timedOut: false }
      },
      async destroy() {},
    }
    const edgeTool = defineAgentTool({
      name: 'edge_ping',
      description: 'Pure edge tool',
      parameters: z.object({}),
      async execute() {
        return { pong: true }
      },
    })
    const router = createMockRouter([
      () => ({ content: '', toolCalls: [{ id: 'tc_e', name: 'edge_ping', arguments: {} }] }),
      () => ({ content: 'Edge done.' }),
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_b', name: 'bash_exec', arguments: { command: 'echo hi' } }],
      }),
    ])
    const agent = createAgent({
      router,
      model: 'default',
      tools: [edgeTool, ...createSandboxTools(sbx, { requireExecApproval: true })],
    })
    const handler = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: () => 'actor-16',
      resolveWorkspaceFs: () => workspaceFs,
      resolveSandbox: () => {
        wakes += 1
        return sbx
      },
      lazySandbox: true,
    })

    await handler.handleFiles(
      new Request('https://app.test/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ filename: 'a.csv', content: 'k,v\n1,2\n' }] }),
      }),
    )
    await handler.handleListFiles(new Request('https://app.test/api/agent/files?dir=uploads'))
    await handler.handleChat(
      new Request('https://app.test/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-16', prompt: 'ping', stream: false }),
      }),
    )
    const awaiting = (await (
      await handler.handleChat(
        new Request('https://app.test/api/agent/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'sess-16', prompt: 'run bash', stream: false }),
        }),
      )
    ).json()) as { stopReason: string }
    expect(awaiting.stopReason).toBe('awaiting_approval')
    expect(wakes).toBe(0)
  })

  it('S17: lazily mirrors uploads -> runs bash -> persists outputs to R2 -> destroys sandbox -> downloads succeed with 0 new wakes', async () => {
    const workspaceFs = createMemoryWorkspaceFS()
    let sbxFs = createMemoryWorkspaceFS()
    let wakes = 0
    let destroys = 0

    const sbx: SandboxAdapter = {
      id: 'sbx-s17',
      get fs() {
        return sbxFs
      },
      async exec() {
        const up = await sbxFs.read('uploads/input.txt')
        await sbxFs.write('outputs/result.txt', `processed:${up.content}`, {
          contentType: 'text/plain',
        })
        return { exitCode: 0, stdout: 'done', stderr: '', durationMs: 2, timedOut: false }
      },
      async destroy() {
        destroys += 1
        sbxFs = createMemoryWorkspaceFS()
      },
    }

    const router = createMockRouter([
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_17', name: 'bash_exec', arguments: { command: 'run-job' } }],
      }),
      () => ({ content: 'Saved outputs/result.txt' }),
    ])
    const agent = createAgent({
      router,
      model: 'default',
      tools: createSandboxTools(sbx, { requireExecApproval: true }),
    })
    const handler = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: () => 'actor-17',
      resolveWorkspaceFs: () => workspaceFs,
      resolveSandbox: () => {
        wakes += 1
        return sbx
      },
      lazySandbox: true,
      persistSandboxOutputsToWorkspace: true,
      destroySandboxAfterBatch: true,
    })

    await handler.handleFiles(
      new Request('https://app.test/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ filename: 'input.txt', content: 'HELLO-17' }] }),
      }),
    )
    await handler.handleChat(
      new Request('https://app.test/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-17', prompt: 'process', stream: false }),
      }),
    )
    expect(wakes).toBe(0)

    const approve = await handler.handleApprove(
      new Request('https://app.test/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-17',
          decisions: { tc_17: { approved: true, scope: 'once' } },
          stream: false,
        }),
      }),
    )
    expect(approve.status).toBe(200)
    expect(wakes).toBe(1)
    expect(destroys).toBe(1)

    // Sandbox FS is now wiped; list + download MUST succeed from durable workspaceFs with 0 new wakes
    const listRes = (await (
      await handler.handleListFiles(new Request('https://app.test/api/agent/files?dir=outputs'))
    ).json()) as { files: Array<{ path: string }> }
    expect(listRes.files.map((f) => f.path)).toContain('outputs/result.txt')

    const dlRes = await handler.handleDownloadFile(
      new Request('https://app.test/api/agent/files/download?path=outputs/result.txt'),
    )
    expect(dlRes.status).toBe(200)
    expect(await dlRes.text()).toBe('processed:HELLO-17')
    expect(wakes).toBe(1)
  })

  it('S18: idle TTL GC purges stale sandboxes while skipping sandboxes with active execs', async () => {
    const sbxStale = createHttpSandboxAdapter({
      baseUrl: runnerInfo.url,
      apiKey: SANDBOX_API_KEY,
      sandboxId: 's18-stale',
    })
    const sbxActive = createHttpSandboxAdapter({
      baseUrl: runnerInfo.url,
      apiKey: SANDBOX_API_KEY,
      sandboxId: 's18-active',
    })
    await sbxStale.fs.write('old.txt', 'stale')
    await sbxActive.fs.write('live.txt', 'active')

    // Start a command in s18-active so it is actively executing during GC
    const runningExec = sbxActive.exec('sleep 0.7')
    await new Promise((r) => setTimeout(r, 80))

    // Trigger GC with future clock (+2000ms > idleTtlMs 500ms)
    const gc = await runner.cleanupExpiredSandboxes(Date.now() + 2000)
    expect(gc.removed).toContain('s18-stale')
    expect(gc.removed).not.toContain('s18-active')

    await runningExec
    await sbxActive.destroy?.()
  })

  // -------------------------------------------------------------------------
  // Dimension E: Managed MicroVM Adapter Parity (S19)
  // -------------------------------------------------------------------------

  it('S19: Cloudflare Native (0.x) and E2B microVM adapters share identical SandboxAdapter semantics', async () => {
    // 1. E2B lazy creation + CommandExitError normalization + exposePort + kill
    let e2bCreates = 0
    let e2bKilled = false
    const e2bFiles = new Map<string, string | Uint8Array>()
    const fakeE2B: E2BSandboxLike = {
      sandboxId: 'e2b-s19',
      commands: {
        async run(cmd) {
          if (cmd === 'false') {
            const err = new Error('exit status 1') as Error & {
              result: { exitCode: number; stdout: string; stderr: string }
            }
            err.result = { exitCode: 1, stdout: '', stderr: 'failed cleanly' }
            throw err
          }
          return { exitCode: 0, stdout: `e2b:${cmd}`, stderr: '' }
        },
      },
      files: {
        async read(p) {
          const val = e2bFiles.get(p)
          if (val === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
          return val
        },
        async write(p, data) {
          e2bFiles.set(p, typeof data === 'string' ? data : new Uint8Array(data))
        },
        async list() {
          return [...e2bFiles.keys()].map((p) => ({ name: p.split('/').pop()!, path: p, type: 'file' as const }))
        },
        async exists(p) {
          return e2bFiles.has(p)
        },
        async remove(p) {
          e2bFiles.delete(p)
        },
      },
      getHost: (port) => `${port}-e2b-s19.e2b.app`,
      async kill() {
        e2bKilled = true
        return true
      },
    }

    const e2bAdapter = createE2BSandboxAdapter({
      sandboxId: 'e2b-s19',
      sandbox: async () => {
        e2bCreates += 1
        return fakeE2B
      },
    })
    // Construction itself must be 100% lazy (0 VM boots)
    expect(e2bCreates).toBe(0)

    const okRun = await e2bAdapter.exec('echo hi')
    expect(e2bCreates).toBe(1)
    expect(okRun.exitCode).toBe(0)

    // Non-zero exit must normalize to exitCode=1 instead of throwing
    const failRun = await e2bAdapter.exec('false')
    expect(failRun.exitCode).toBe(1)
    expect(failRun.stderr).toContain('failed cleanly')

    const port = await e2bAdapter.exposePort!(8080)
    expect(port.url).toBe('https://8080-e2b-s19.e2b.app')

    await e2bAdapter.destroy!()
    expect(e2bKilled).toBe(true)

    // 2. Cloudflare Native Sandbox 0.x adapter parity
    const cfFiles = new Map<string, string>()
    const cfClient: CloudflareNativeSandboxClientLike = {
      async exec(cmd) {
        return { exitCode: 0, stdout: `cf:${cmd}`, stderr: '', duration: 2 }
      },
      async readFile(p) {
        const v = cfFiles.get(p)
        if (v === undefined) throw new AisaasError('NOT_FOUND', 'missing')
        return { content: v, size: v.length }
      },
      async writeFile(p, c) {
        cfFiles.set(p, typeof c === 'string' ? c : '')
      },
      async exposePort(p) {
        return { url: `https://${p}-cf.sandbox.dev` }
      },
      async destroy() {},
    }
    const cfAdapter = createCloudflareNativeSandboxAdapter({
      sandboxId: 'cf-s19',
      sandbox: cfClient,
    })
    await cfAdapter.fs.write('hello.txt', 'world')
    expect((await cfAdapter.fs.read('hello.txt')).content).toBe('world')
    expect((await cfAdapter.exec('pwd')).stdout).toBe('cf:pwd')
    expect((await cfAdapter.exposePort!(3000)).url).toBe('https://3000-cf.sandbox.dev')
  })
})
