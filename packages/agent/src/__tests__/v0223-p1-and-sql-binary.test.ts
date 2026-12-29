import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AisaasError } from '@aisaaskit/core'
import { createNodeSqliteAdapter, type NodeSqliteDatabaseLike } from '@aisaaskit/kit/adapters'
import { AiRouter, type ChatGatewayTurnOutput, type ChatGatewayTurnRequest } from '@aisaaskit/kit/ai'
import {
  createAgent,
  createAgentHandlers,
  createMemoryAgentSessionStore,
  defineAgentTool,
  parseAgentSseStream,
  type AgentStreamEvent,
  type AgentTool,
  type AgentToolExecutionRecord,
} from '../agent.js'
import { createSqlWorkspaceFS } from '../workspace-fs.js'

const encoder = new TextEncoder()

async function createInMemoryNodeSqlite(): Promise<{
  db: NodeSqliteDatabaseLike & { close(): void }
}> {
  const modName = 'node:sqlite'
  const mod = (await import(modName)) as {
    DatabaseSync: new (path: string) => NodeSqliteDatabaseLike & { close(): void }
  }
  return { db: new mod.DatabaseSync(':memory:') }
}

type ScriptEntry =
  | ChatGatewayTurnOutput
  | ((req: ChatGatewayTurnRequest, idx: number) => ChatGatewayTurnOutput)

function turn(
  content: string,
  toolCalls: ChatGatewayTurnOutput['toolCalls'] = [],
): ChatGatewayTurnOutput {
  return { content, toolCalls, tokensIn: 12, tokensOut: 6, costUsd: 0.0002 }
}

function createScriptedRouter(
  script: ScriptEntry[],
  seen: ChatGatewayTurnRequest[] = [],
  opts?: {
    onStreamTurn?: (
      req: ChatGatewayTurnRequest,
      idx: number,
      defaultOutput: ChatGatewayTurnOutput,
    ) => AsyncGenerator<
      { type: 'text_delta'; text: string } | { type: 'complete'; output: ChatGatewayTurnOutput },
      void,
      void
    >
  },
): AiRouter {
  let idx = 0
  const next = (req: ChatGatewayTurnRequest): { output: ChatGatewayTurnOutput; current: number } => {
    seen.push(req)
    const entry = script[Math.min(idx, script.length - 1)]
    const current = idx
    idx += 1
    return {
      output: typeof entry === 'function' ? entry(req, current) : entry,
      current,
    }
  }
  return new AiRouter({
    projectId: 'proj_v0223',
    env: 'local',
    routes: {
      default: {
        primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
        fallbacks: [],
      },
    },
    onUsageCost: () => undefined,
    chatTransport: {
      async invokeTurn(req) {
        return next(req).output
      },
      async *streamTurn(req) {
        const { output, current } = next(req)
        if (opts?.onStreamTurn) {
          yield* opts.onStreamTurn(req, current, output)
          return
        }
        if (output.content) yield { type: 'text_delta', text: output.content }
        yield { type: 'complete', output }
      },
    },
  })
}

function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

async function readSseEvents(res: Response): Promise<AgentStreamEvent[]> {
  const out: AgentStreamEvent[] = []
  for await (const ev of parseAgentSseStream(res)) {
    out.push(ev)
  }
  return out
}

// 1x1 transparent PNG (68 bytes, contains PNG magic bytes, 0x00 nulls, high bytes >= 0x80)
const SAMPLE_PNG_68B = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82, 0xff,
])

describe('v0.2.23 SqlWorkspaceFS binary integrity & zero-DDL encoding', () => {
  it('round-trips binary PNG and full 0x00-0xFF byte range losslessly with zero null bytes in SQL TEXT', async () => {
    const { db: rawDb } = await createInMemoryNodeSqlite()
    try {
      const adapter = createNodeSqliteAdapter(rawDb)
      const fs = createSqlWorkspaceFS({ db: adapter, ownerId: 'tenant_bin' })

      // 1) 68B PNG
      const pngStat = await fs.write('outputs/pixel.png', SAMPLE_PNG_68B, {
        contentType: 'image/png',
      })
      expect(pngStat.size).toBe(68)

      const pngBytes = await fs.readBytes('outputs/pixel.png')
      expect(pngBytes).not.toBeNull()
      expect(pngBytes!.byteLength).toBe(68)
      expect(Array.from(pngBytes!)).toEqual(Array.from(SAMPLE_PNG_68B))

      // 2) Full 0x00..0xFF buffer without explicit binary contentType
      const allBytes = new Uint8Array(256)
      for (let i = 0; i < 256; i++) allBytes[i] = i
      const binStat = await fs.write('outputs/all-bytes.bin', allBytes)
      expect(binStat.size).toBe(256)

      const readBackAll = await fs.readBytes('outputs/all-bytes.bin')
      expect(readBackAll).not.toBeNull()
      expect(Array.from(readBackAll!)).toEqual(Array.from(allBytes))

      // 3) Large binary buffer (> 64KB) exercises chunked Edge-safe base64 without stack overflow
      const largeBin = new Uint8Array(96 * 1024)
      for (let i = 0; i < largeBin.length; i++) largeBin[i] = i & 0xff
      const largeStat = await fs.write('outputs/large.bin', largeBin, {
        contentType: 'application/octet-stream',
      })
      expect(largeStat.size).toBe(largeBin.byteLength)
      const largeBack = await fs.readBytes('outputs/large.bin')
      expect(largeBack?.byteLength).toBe(largeBin.byteLength)
      expect(largeBack![0]).toBe(0)
      expect(largeBack![largeBin.length - 1]).toBe((largeBin.length - 1) & 0xff)

      // 4) Raw SQL TEXT column must contain ZERO null bytes and use __aisaas_b64__: prefix
      const rows = await adapter.query<{ path: string; content: string; size_bytes: number }>(
        'SELECT path, content, size_bytes FROM agent_workspace_files WHERE owner_id = ?',
        ['tenant_bin'],
      )
      expect(rows.length).toBe(3)
      for (const r of rows) {
        expect(r.content.includes('\0')).toBe(false)
        expect(r.content.startsWith('__aisaas_b64__:')).toBe(true)
      }

      // 5) read() never leaks the sentinel prefix
      const textRead = await fs.read('outputs/pixel.png')
      expect(textRead.content.startsWith('__aisaas_b64__:')).toBe(false)
      expect(textRead.size).toBe(68)

      // 6) edit() rejects binary files with VALIDATION_ERROR
      await expect(
        fs.edit('outputs/pixel.png', [{ target: 'PNG', replacement: 'JPG' }]),
      ).rejects.toMatchObject({
        name: 'AisaasError',
        code: 'VALIDATION_ERROR',
      })
      try {
        await fs.edit('outputs/pixel.png', [{ target: 'PNG', replacement: 'JPG' }])
      } catch (err) {
        expect(err).toBeInstanceOf(AisaasError)
        expect((err as AisaasError).message).toContain('binary workspace file')
      }

      // 7) Missing file readBytes() returns null
      expect(await fs.readBytes('outputs/missing.png')).toBeNull()
    } finally {
      rawDb.close()
    }
  })

  it('escapes and unescapes plain text starting with sentinel prefixes cleanly across write/read/readBytes/edit', async () => {
    const { db: rawDb } = await createInMemoryNodeSqlite()
    try {
      const adapter = createNodeSqliteAdapter(rawDb)
      const fs = createSqlWorkspaceFS({ db: adapter, ownerId: 'tenant_txt' })

      const tricky1 = '__aisaas_b64__:not-actually-binary\nline2'
      const tricky2 = '__aisaas_txt__:already-prefixed'

      await fs.write('notes/tricky1.txt', tricky1)
      await fs.write('notes/tricky2.txt', tricky2)

      // Raw SQL stores escaped sentinel
      const raw1 = await adapter.first<{ content: string; size_bytes: number }>(
        'SELECT content, size_bytes FROM agent_workspace_files WHERE owner_id = ? AND path = ?',
        ['tenant_txt', 'notes/tricky1.txt'],
      )
      expect(raw1?.content).toBe(`__aisaas_txt__:${tricky1}`)
      expect(Number(raw1?.size_bytes)).toBe(encoder.encode(tricky1).byteLength)

      // read() and readBytes() return exact original text/bytes
      expect((await fs.read('notes/tricky1.txt')).content).toBe(tricky1)
      expect(Array.from((await fs.readBytes('notes/tricky1.txt'))!)).toEqual(
        Array.from(encoder.encode(tricky1)),
      )
      expect((await fs.read('notes/tricky2.txt')).content).toBe(tricky2)

      // edit() unescapes before editing and re-escapes if result still starts with sentinel
      const edited = await fs.edit('notes/tricky1.txt', [
        { target: 'line2', replacement: 'line2-updated' },
      ])
      expect(edited.replacements).toBe(1)
      expect((await fs.read('notes/tricky1.txt')).content).toBe(
        '__aisaas_b64__:not-actually-binary\nline2-updated',
      )

      // Plain UTF-8 text stays human-readable in SQL without any sentinel prefix
      await fs.write('notes/plain.md', '# Hello 世界')
      const rawPlain = await adapter.first<{ content: string }>(
        'SELECT content FROM agent_workspace_files WHERE owner_id = ? AND path = ?',
        ['tenant_txt', 'notes/plain.md'],
      )
      expect(rawPlain?.content).toBe('# Hello 世界')
      expect(Array.from((await fs.readBytes('notes/plain.md'))!)).toEqual(
        Array.from(encoder.encode('# Hello 世界')),
      )
    } finally {
      rawDb.close()
    }
  })
})

describe('v0.2.23 Agent Protocol v2 P1', () => {
  it('GET /runs/:runId/events replays only missed frames via Last-Event-ID (in-memory, live, and cold isolate) + enforces actor isolation', async () => {
    const store = createMemoryAgentSessionStore()
    let releaseSecondChunk!: () => void
    const secondChunkGate = new Promise<void>((r) => {
      releaseSecondChunk = r
    })

    const router = createScriptedRouter([turn('chunk-A chunk-B')], [], {
      async *onStreamTurn(_req, _idx, output) {
        yield { type: 'text_delta', text: 'chunk-A ' }
        await secondChunkGate
        yield { type: 'text_delta', text: 'chunk-B' }
        yield { type: 'complete', output }
      },
    })

    const agent = createAgent({ router, model: 'default', sessionStore: store })
    const handlers = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: (req) => req.headers.get('x-actor-id'),
    })

    // Start an SSE run with explicit operationId (= runId)
    const runId = 'op_resume_1'
    const chatRes = await handlers.handleRequest(
      postJson(
        'https://app.test/api/agent/chat',
        { prompt: 'stream me', sessionId: 'sess_res', operationId: runId, stream: true },
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(chatRes.status).toBe(200)

    // Consume first 3 events from the primary stream (run_start, step_start, first text_delta)
    const primaryEvents: AgentStreamEvent[] = []
    const primaryReader = parseAgentSseStream(chatRes)
    const firstThreeDone = (async () => {
      for await (const ev of primaryReader) {
        primaryEvents.push(ev)
        if (ev.type === 'text_delta' && ev.text === 'chunk-A ') {
          break
        }
      }
    })()
    await firstThreeDone
    const lastSeenSeq = primaryEvents[primaryEvents.length - 1].seq!
    expect(lastSeenSeq).toBe(3)

    // 1) Cross-actor rejection on live run
    const bobLiveRes = await handlers.handleRequest(
      new Request(`https://app.test/api/agent/runs/${runId}/events`, {
        headers: { 'x-actor-id': 'user:bob', 'last-event-id': `${runId}:${lastSeenSeq}` },
      }),
    )
    expect(bobLiveRes.status).toBe(403)

    // 2) Live subscription from Last-Event-ID while run is still active
    const liveReconnectRes = await handlers.handleRequest(
      new Request(`https://app.test/api/agent/runs/${runId}/events`, {
        headers: { 'x-actor-id': 'user:alice', 'last-event-id': `${runId}:${lastSeenSeq}` },
      }),
    )
    expect(liveReconnectRes.status).toBe(200)
    expect(liveReconnectRes.headers.get('content-type')).toContain('text/event-stream')

    // Drain remaining primary events in background and release the gate
    const drainPrimary = (async () => {
      for await (const ev of primaryReader) {
        primaryEvents.push(ev)
      }
    })()
    releaseSecondChunk()

    const liveMissedEvents = await readSseEvents(liveReconnectRes)
    await drainPrimary

    expect(liveMissedEvents.length).toBeGreaterThan(0)
    expect(liveMissedEvents.every((e) => (e.seq ?? 0) > lastSeenSeq)).toBe(true)
    expect(liveMissedEvents.some((e) => e.type === 'text_delta' && e.text === 'chunk-B')).toBe(true)
    expect(liveMissedEvents.some((e) => e.type === 'run_complete')).toBe(true)

    // 3) Replay finished run from in-memory buffer using plain integer ?lastEventId=
    const memReplayRes = await handlers.handleRequest(
      new Request(`https://app.test/api/agent/runs/${runId}/events?lastEventId=${lastSeenSeq}`, {
        headers: { 'x-actor-id': 'user:alice' },
      }),
    )
    expect(memReplayRes.status).toBe(200)
    const memMissed = await readSseEvents(memReplayRes)
    expect(memMissed.map((e) => e.seq)).toEqual(liveMissedEvents.map((e) => e.seq))

    // 4) Cold isolate replay (brand-new handler instance with empty in-memory map, sharing only sessionStore)
    const coldHandlers = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: (req) => req.headers.get('x-actor-id'),
    })
    const coldBobRes = await coldHandlers.handleRequest(
      new Request(
        `https://app.test/api/agent/runs/${runId}/events?sessionId=sess_res&lastEventId=${runId}:${lastSeenSeq}`,
        { headers: { 'x-actor-id': 'user:bob' } },
      ),
    )
    expect(coldBobRes.status).toBe(403)

    const coldAliceRes = await coldHandlers.handleRequest(
      new Request(
        `https://app.test/api/agent/runs/${runId}/events?sessionId=sess_res`,
        { headers: { 'x-actor-id': 'user:alice', 'last-event-id': `${runId}:${lastSeenSeq}` } },
      ),
    )
    expect(coldAliceRes.status).toBe(200)
    const coldMissed = await readSseEvents(coldAliceRes)
    expect(coldMissed.map((e) => e.seq)).toEqual(liveMissedEvents.map((e) => e.seq))
    expect(coldMissed.some((e) => e.type === 'run_complete')).toBe(true)

    // 5) Unknown runId -> 404
    const notFoundRes = await coldHandlers.handleRequest(
      new Request('https://app.test/api/agent/runs/op_does_not_exist/events', {
        headers: { 'x-actor-id': 'user:alice' },
      }),
    )
    expect(notFoundRes.status).toBe(404)
  })

  it('POST /runs/:runId/cancel aborts an in-flight slow tool call, persists state, emits run_end cancelled:true, enforces actor isolation & already_finished idempotency', async () => {
    let toolStartedResolve!: () => void
    const toolStarted = new Promise<void>((r) => {
      toolStartedResolve = r
    })
    let signalAbortedInTool = false

    const slowSandboxTool = defineAgentTool({
      name: 'bash_exec',
      description: 'Run slow sandbox command',
      parameters: z.object({ command: z.string() }),
      async execute(_args, ctx) {
        toolStartedResolve()
        return await new Promise((resolve) => {
          const timer = setTimeout(() => {
            resolve({ exit_code: 0, stdout: 'never reached' })
          }, 10_000)
          ctx.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              signalAbortedInTool = true
              resolve({ exit_code: -1, cancelled: true, stdout: 'partial-out' })
            },
            { once: true },
          )
        })
      },
    })

    const router = createScriptedRouter([
      turn('Running command...', [
        { id: 'tc_slow_1', name: 'bash_exec', arguments: { command: 'sleep 10' } },
      ]),
      turn('Should not be reached after cancel'),
    ])
    const agent = createAgent({ router, model: 'default', tools: [slowSandboxTool] })
    const handlers = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: (req) => req.headers.get('x-actor-id'),
    })

    const runId = 'op_cancel_slow_1'
    const sseRes = await handlers.handleRequest(
      postJson(
        'https://app.test/api/agent/chat',
        { prompt: 'run sleep', sessionId: 'sess_cancel', operationId: runId, stream: true },
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(sseRes.status).toBe(200)

    const collectPromise = readSseEvents(sseRes)
    await toolStarted

    // Wrong actor cannot cancel Alice's run
    const bobCancel = await handlers.handleRequest(
      postJson(
        `https://app.test/api/agent/runs/${runId}/cancel`,
        {},
        { 'x-actor-id': 'user:bob' },
      ),
    )
    expect(bobCancel.status).toBe(403)

    // Alice cancels the active run
    const aliceCancel = await handlers.handleRequest(
      postJson(
        `https://app.test/api/agent/runs/${runId}/cancel`,
        {},
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(aliceCancel.status).toBe(200)
    expect(await aliceCancel.json()).toEqual({
      ok: true,
      runId,
      cancelled: true,
      status: 'cancelled',
      confirmed: true,
    })

    const events = await collectPromise
    expect(signalAbortedInTool).toBe(true)

    const toolEnd = events.find(
      (e): e is Extract<AgentStreamEvent, { type: 'tool_execution_end' }> =>
        e.type === 'tool_execution_end' && e.toolCallId === 'tc_slow_1',
    )
    expect(toolEnd).toBeDefined()
    expect(toolEnd?.cancelled).toBe(true)

    const runEnd = events.find(
      (e): e is Extract<AgentStreamEvent, { type: 'run_end' }> => e.type === 'run_end',
    )
    expect(runEnd).toBeDefined()
    expect(runEnd?.cancelled).toBe(true)
    expect(runEnd?.stopReason).toBe('cancelled')

    // Session is persisted cleanly (not stuck) with cancelled tool record
    const sess = await agent.getSession('sess_cancel', 'user:alice')
    expect(sess?.status).toBe('active')
    expect(sess?.pendingApprovals).toEqual([])
    const toolRecords = sess?.meta?.toolExecutionRecords as Record<string, AgentToolExecutionRecord>
    expect(toolRecords.tc_slow_1).toMatchObject({
      toolCallId: 'tc_slow_1',
      toolName: 'bash_exec',
      status: 'cancelled',
      cancelled: true,
    })

    // Second cancel call is idempotent -> still reports the confirmed cancellation
    // (a run that ended on its own reports `already_finished` instead).
    const secondCancel = await handlers.handleRequest(
      postJson(
        `https://app.test/api/agent/runs/${runId}/cancel`,
        {},
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(secondCancel.status).toBe(200)
    expect(await secondCancel.json()).toEqual({
      ok: true,
      runId,
      cancelled: true,
      status: 'cancelled',
      confirmed: true,
    })

    // Unknown run -> 404
    const missingCancel = await handlers.handleRequest(
      postJson(
        'https://app.test/api/agent/runs/op_missing/cancel',
        {},
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(missingCancel.status).toBe(404)
  })

  it('POST /runs/:runId/cancel persists partial streamed assistant text when aborted mid-LLM turn', async () => {
    let firstDeltaSent!: () => void
    const firstDeltaReady = new Promise<void>((r) => {
      firstDeltaSent = r
    })

    const router = createScriptedRouter([turn('Hello partial world')], [], {
      async *onStreamTurn(req) {
        yield { type: 'text_delta', text: 'Partial answer so far...' }
        firstDeltaSent()
        await new Promise<void>((_, reject) => {
          const onAbort = () => {
            const err = new Error('The operation was aborted')
            err.name = 'AbortError'
            reject(err)
          }
          if (req.signal?.aborted) onAbort()
          else req.signal?.addEventListener('abort', onAbort, { once: true })
        })
      },
    })

    const agent = createAgent({ router, model: 'default' })
    const handlers = createAgentHandlers(agent)
    const runId = 'op_cancel_llm'

    const sseRes = await handlers.handleRequest(
      postJson('https://app.test/chat', {
        prompt: 'write essay',
        sessionId: 'sess_partial',
        operationId: runId,
        stream: true,
      }),
    )
    const sidCookie = (sseRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const eventsPromise = readSseEvents(sseRes)
    await firstDeltaReady

    const cancelRes = await handlers.handleRequest(
      postJson(`https://app.test/runs/${runId}/cancel`, {}, { cookie: sidCookie }),
    )
    expect(cancelRes.status).toBe(200)

    const events = await eventsPromise
    expect(events.some((e) => e.type === 'run_end' && e.cancelled === true)).toBe(true)

    const session = await agent.getSession('sess_partial')
    const lastMsg = session?.messages[session.messages.length - 1]
    expect(lastMsg?.role).toBe('assistant')
    expect(lastMsg?.content).toBe('Partial answer so far...')
    expect(lastMsg?.meta).toMatchObject({ partial: true, cancelled: true })
  })

  it('GET /sessions/:id returns toolExecutionRecords (exitCode, durationMs, status, declined, declineReason) and approvalAudit', async () => {
    const execTool: AgentTool = defineAgentTool({
      name: 'shell_cmd',
      description: 'Run shell command',
      parameters: z.object({ cmd: z.string() }),
      async execute(args) {
        if (args.cmd === 'fail') {
          return { exit_code: 2, stderr: 'boom' }
        }
        return { exit_code: 0, stdout: 'ok' }
      },
    })

    const dangerTool: AgentTool = defineAgentTool({
      name: 'drop_db',
      description: 'Drop database',
      parameters: z.object({ target: z.string() }),
      requireApproval: true,
      async execute() {
        return { ok: true }
      },
    })

    const router = createScriptedRouter([
      turn('', [
        { id: 'tc_ok', name: 'shell_cmd', arguments: { cmd: 'ls' } },
        { id: 'tc_err', name: 'shell_cmd', arguments: { cmd: 'fail' } },
        { id: 'tc_dec', name: 'drop_db', arguments: { target: 'prod' } },
      ]),
      turn('All done after decline'),
    ])

    const agent = createAgent({ router, model: 'default', tools: [execTool, dangerTool] })
    const handlers = createAgentHandlers(agent, {
      resolveActorKey: (req) => req.headers.get('x-actor-id'),
    })

    const chatRes = await handlers.handleRequest(
      postJson(
        'https://app.test/chat',
        { prompt: 'do work', sessionId: 'sess_rich' },
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(chatRes.status).toBe(200)
    const chatJson = (await chatRes.json()) as { stopReason: string }
    expect(chatJson.stopReason).toBe('awaiting_approval')

    const declineRes = await handlers.handleRequest(
      postJson(
        'https://app.test/approve',
        {
          sessionId: 'sess_rich',
          decisions: { tc_dec: { approved: false, reason: 'Too risky for prod' } },
        },
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(declineRes.status).toBe(200)

    const sessionRes = await handlers.handleRequest(
      new Request('https://app.test/sessions/sess_rich', {
        headers: { 'x-actor-id': 'user:alice' },
      }),
    )
    expect(sessionRes.status).toBe(200)
    const body = (await sessionRes.json()) as {
      ok: boolean
      session: {
        meta: {
          toolExecutionRecords: Record<string, AgentToolExecutionRecord>
          approvalAudit: Array<{ toolCallId: string; decision: string; reason?: string }>
        }
      }
      toolRecords: Record<string, AgentToolExecutionRecord>
    }

    expect(body.ok).toBe(true)
    const records = body.session.meta.toolExecutionRecords
    expect(body.toolRecords).toEqual(records)

    expect(records.tc_ok).toMatchObject({
      toolCallId: 'tc_ok',
      toolName: 'shell_cmd',
      args: { cmd: 'ls' },
      status: 'done',
      exitCode: 0,
    })
    expect(typeof records.tc_ok.durationMs).toBe('number')

    expect(records.tc_err).toMatchObject({
      toolCallId: 'tc_err',
      toolName: 'shell_cmd',
      status: 'error',
      exitCode: 2,
      error: 'boom',
    })

    expect(records.tc_dec).toMatchObject({
      toolCallId: 'tc_dec',
      toolName: 'drop_db',
      status: 'declined',
      declined: true,
      declineReason: 'Too risky for prod',
    })

    expect(body.session.meta.approvalAudit).toEqual([
      expect.objectContaining({
        toolCallId: 'tc_dec',
        decision: 'declined',
        reason: 'Too risky for prod',
      }),
    ])
  })

  it('POST /chat supports regenerateFrom="last" (without prompt) and regenerateFrom=<msgId> with edited prompt (JSON & SSE)', async () => {
    const seenRequests: ChatGatewayTurnRequest[] = []
    const calcTool = defineAgentTool({
      name: 'calc',
      description: 'Calculate',
      parameters: z.object({ expr: z.string() }),
      async execute(args) {
        return { value: args.expr }
      },
    })

    const router = createScriptedRouter(
      [
        // Turn 1: user "first question" -> assistant "first answer"
        turn('first answer'),
        // Turn 2: user "second question" -> tool call + assistant "second answer v1"
        turn('', [{ id: 'tc_turn2', name: 'calc', arguments: { expr: '2+2' } }]),
        turn('second answer v1'),
        // Turn 3 (regenerateFrom: 'last', no prompt -> reuses "second question"):
        turn('second answer v2'),
        // Turn 4 (regenerateFrom: firstUserMsgId, prompt: 'edited first' via SSE):
        turn('edited first answer'),
      ],
      seenRequests,
    )

    const agent = createAgent({ router, model: 'default', tools: [calcTool] })
    const handlers = createAgentHandlers(agent, {
      resolveActorKey: (req) => req.headers.get('x-actor-id'),
    })

    // Missing sessionId with regenerateFrom -> 400
    const badMissingSess = await handlers.handleRequest(
      postJson(
        'https://app.test/chat',
        { regenerateFrom: 'last' },
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(badMissingSess.status).toBe(400)

    // Turn 1
    const r1 = await handlers.handleRequest(
      postJson(
        'https://app.test/chat',
        { sessionId: 'sess_regen', prompt: 'first question' },
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(r1.status).toBe(200)

    // Turn 2 (runs tool tc_turn2)
    const r2 = await handlers.handleRequest(
      postJson(
        'https://app.test/chat',
        { sessionId: 'sess_regen', prompt: 'second question' },
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(r2.status).toBe(200)

    const beforeRegen = await agent.getSession('sess_regen', 'user:alice')
    const userMessages = beforeRegen!.messages.filter((m) => m.role === 'user')
    expect(userMessages.map((m) => m.content)).toEqual(['first question', 'second question'])
    expect(
      (beforeRegen?.meta?.toolExecutionRecords as Record<string, unknown>)?.tc_turn2,
    ).toBeDefined()
    const firstUserMsgId = userMessages[0].id

    // Wrong actor cannot regenerate Alice's session
    const bobRegen = await handlers.handleRequest(
      postJson(
        'https://app.test/chat',
        { sessionId: 'sess_regen', regenerateFrom: 'last' },
        { 'x-actor-id': 'user:bob' },
      ),
    )
    expect(bobRegen.status).toBe(403)

    // Unknown user message id -> 400 VALIDATION_ERROR (even in SSE mode!)
    const badMsgIdRes = await handlers.handleRequest(
      postJson(
        'https://app.test/chat',
        { sessionId: 'sess_regen', regenerateFrom: 'msg_nonexistent', stream: true },
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(badMsgIdRes.status).toBe(400)

    // 1) Pure regenerate: regenerateFrom='last' WITHOUT prompt (JSON mode)
    const regenLastRes = await handlers.handleRequest(
      postJson(
        'https://app.test/chat',
        { sessionId: 'sess_regen', regenerateFrom: 'last' },
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(regenLastRes.status).toBe(200)
    const regenLastJson = (await regenLastRes.json()) as {
      ok: boolean
      outputText: string
      messages: Array<{ role: string; content: string }>
    }
    expect(regenLastJson.ok).toBe(true)
    expect(regenLastJson.outputText).toBe('second answer v2')
    // Previous tool call and v1 assistant reply from turn 2 were truncated!
    expect(regenLastJson.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'first question'],
      ['assistant', 'first answer'],
      ['user', 'second question'],
      ['assistant', 'second answer v2'],
    ])
    // Pruned stale toolExecutionRecords for tc_turn2
    const afterLastRegen = await agent.getSession('sess_regen', 'user:alice')
    expect(
      (afterLastRegen?.meta?.toolExecutionRecords as Record<string, unknown>)?.tc_turn2,
    ).toBeUndefined()

    // 2) Edit-and-resend: regenerateFrom=<firstUserMsgId> WITH edited prompt (SSE mode)
    const editRes = await handlers.handleRequest(
      postJson(
        'https://app.test/chat',
        {
          sessionId: 'sess_regen',
          regenerateFrom: firstUserMsgId,
          prompt: 'edited first',
          stream: true,
        },
        { 'x-actor-id': 'user:alice' },
      ),
    )
    expect(editRes.status).toBe(200)
    expect(editRes.headers.get('content-type')).toContain('text/event-stream')
    const editEvents = await readSseEvents(editRes)
    const editComplete = editEvents.find(
      (e): e is Extract<AgentStreamEvent, { type: 'run_complete' }> => e.type === 'run_complete',
    )
    expect(editComplete?.result.outputText).toBe('edited first answer')

    const finalSess = await agent.getSession('sess_regen', 'user:alice')
    expect(finalSess?.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'edited first'],
      ['assistant', 'edited first answer'],
    ])
    // Verify the model only saw the edited first message (all subsequent messages were truncated)
    const lastModelReq = seenRequests[seenRequests.length - 1]
    expect(lastModelReq.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'edited first'],
    ])
  })
})
