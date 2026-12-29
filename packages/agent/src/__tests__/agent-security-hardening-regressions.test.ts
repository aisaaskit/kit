import { describe, expect, it, vi } from 'vitest'
import { AiRouter, type ChatGatewayTurnOutput } from '@aisaaskit/kit/ai'
import {
  createAgent,
  createAgentHandlers,
  createAgentSseResponse,
  createMemoryAgentSessionStore,
} from '../agent.js'
import { createMcpHttpClient } from '../mcp-client.js'
import { createHttpSandboxAdapter } from '../sandbox.js'
import { createMemoryWorkspaceFS } from '../workspace-fs.js'

describe('Track 2 regression suite: Agent, MCP Client & Sandbox security hardening', () => {
  it('agent.ts: enforces fail-closed ownership, namespaces trackedRuns per actor, sanitizes SSE runId & hides internal errors, and checks Content-Length pre-parse', async () => {
    const router = new AiRouter({
      projectId: 'p',
      env: 'local',
      routes: { default: { primary: { provider: 'openai', model: 'gpt-4o-mini' }, fallbacks: [] } },
      onUsageCost: () => {},
      chatTransport: {
        async invokeTurn(): Promise<ChatGatewayTurnOutput> {
          return { content: 'ok', toolCalls: [], tokensIn: 1, tokensOut: 1, costUsd: 0 }
        },
        async *streamTurn() {
          yield { type: 'text_delta', text: 'ok' }
          yield { type: 'complete', output: { content: 'ok', toolCalls: [], tokensIn: 1, tokensOut: 1, costUsd: 0 } }
        },
      },
    })
    const agent = createAgent({ router, model: 'default', sessionStore: createMemoryAgentSessionStore() })
    await agent.run({ sessionId: 's_own', actorKey: 'user:alice', prompt: 'hi' })

    // Fail-closed on empty string & '*'
    await expect(agent.getSession('s_own', '')).rejects.toMatchObject({ status: 403 })
    await expect(agent.getSession('s_own', '*')).rejects.toMatchObject({ status: 403 })
    expect((await agent.getSession('s_own', 'admin', { allowAdminBypass: true }))?.id).toBe('s_own')

    // SSE runId newline injection stripped & internal error hidden by default
    async function* failingStream(): AsyncGenerator<never, void, void> {
      throw new Error('secret-db-password-leak')
    }
    const sseHidden = createAgentSseResponse(failingStream(), { runId: 'run_1\nevent: fake\nid: evil' })
    const hiddenText = await sseHidden.text()
    expect(hiddenText).not.toContain('secret-db-password-leak')
    expect(hiddenText).toContain('Internal server error')
    expect(hiddenText).not.toMatch(/^event: fake$/m)
    expect(hiddenText).not.toMatch(/^id: evil$/m)

    const sseExposed = createAgentSseResponse(failingStream(), { runId: 'run_2', exposeInternalErrors: true })
    expect(await sseExposed.text()).toContain('secret-db-password-leak')

    // Namespaced trackedRuns: Alice and Bob using identical operationId do not overwrite each other
    const handlers = createAgentHandlers(agent, {
      resolveActorKey: (req) => req.headers.get('x-actor'),
      resolveWorkspaceFs: () => createMemoryWorkspaceFS(),
      maxUploadBytes: 32,
      maxUploadsPerRequest: 2,
    })
    await handlers.handleChat(
      new Request('https://a.test/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor': 'user:alice' },
        body: JSON.stringify({ prompt: 'hi alice', operationId: 'shared_op_1' }),
      }),
    )
    await handlers.handleChat(
      new Request('https://a.test/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor': 'user:bob' },
        body: JSON.stringify({ prompt: 'hi bob', operationId: 'shared_op_1' }),
      }),
    )
    const aliceReplay = await handlers.handleRequest(
      new Request('https://a.test/runs/shared_op_1/events', { headers: { 'x-actor': 'user:alice' } }),
    )
    const bobReplay = await handlers.handleRequest(
      new Request('https://a.test/runs/shared_op_1/events', { headers: { 'x-actor': 'user:bob' } }),
    )
    expect(aliceReplay.status).toBe(200)
    expect(bobReplay.status).toBe(200)

    // Content-Length pre-check rejects oversized upload BEFORE request.formData() is called
    const formDataSpy = vi.fn()
    const oversizedReq = new Request('https://a.test/files', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=---abc',
        'content-length': '99999999',
        'x-actor': 'user:alice',
      },
      body: 'dummy',
    })
    Object.defineProperty(oversizedReq, 'formData', { value: formDataSpy })
    const uploadRes = await handlers.handleFiles(oversizedReq)
    expect(uploadRes.status).toBe(413)
    expect(formDataSpy).not.toHaveBeenCalled()
  })

  it('mcp-client.ts & sandbox.ts regressions', async () => {
    // 1. mcp-client.ts: rejects non-http(s) URL scheme
    expect(() => createMcpHttpClient({ name: 'bad', url: 'file:///etc/passwd' })).toThrow(/protocol/)

    // 2. sandbox.ts: caps streaming stdout/stderr bytes & cleans up externalSignal listener in finally
    const enc2 = new TextEncoder()
    const removeSpy = vi.fn()
    const addSpy = vi.fn()
    const fakeSignal = {
      aborted: false,
      addEventListener: addSpy,
      removeEventListener: removeSpy,
    } as unknown as AbortSignal
    const sbx = createHttpSandboxAdapter({
      baseUrl: 'https://runner.test',
      fetchImpl: (async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc2.encode(`event: stdout\ndata: ${JSON.stringify({ chunk: 'A'.repeat(200) })}\n\n`))
              c.enqueue(enc2.encode('event: exit\ndata: {"exitCode":0}\n\n'))
              c.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )) as unknown as typeof fetch,
    })
    const streamRes = await sbx.execStream!('yes', { signal: fakeSignal, maxBufferBytes: 32 })
    expect(streamRes.stdout.length).toBeLessThanOrEqual(32)
    expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length)
  })
})
