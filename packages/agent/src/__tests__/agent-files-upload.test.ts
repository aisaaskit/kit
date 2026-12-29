import { describe, expect, it } from 'vitest'
import {
  AiRouter,
  type ChatGatewayStreamEvent,
  type ChatGatewayTurnRequest,
} from '@aisaaskit/kit/ai'
import {
  createAgent,
  createAgentHandlers,
  createAgentHttpHandler,
  parseAgentSseStream,
  type AgentAttachmentRef,
  type AgentUploadedFile,
} from '../agent.js'
import type { SandboxAdapter } from '../sandbox.js'
import { createMemoryWorkspaceFS, type AgentWorkspaceFS } from '../workspace-fs.js'

function createMockAgent(opts?: {
  onChat?: (req: ChatGatewayTurnRequest) => void
  streamHandler?: (
    req: ChatGatewayTurnRequest,
  ) => AsyncGenerator<ChatGatewayStreamEvent, void, void>
}) {
  const observedUserMessages: string[] = []
  const router = new AiRouter({
    projectId: 'proj_test',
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
        opts?.onChat?.(req)
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')
        if (lastUser) observedUserMessages.push(lastUser.content)
        return {
          content: 'Inspected attached files.',
          toolCalls: [],
          tokensIn: 20,
          tokensOut: 10,
          costUsd: 0.0001,
        }
      },
      async *streamTurn(req) {
        opts?.onChat?.(req)
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')
        if (lastUser) observedUserMessages.push(lastUser.content)
        if (opts?.streamHandler) {
          yield* opts.streamHandler(req)
          return
        }
        yield { type: 'text_delta', text: 'Hello ' }
        yield { type: 'text_delta', text: 'world' }
        yield {
          type: 'complete',
          output: {
            content: 'Hello world',
            toolCalls: [],
            tokensIn: 10,
            tokensOut: 5,
            costUsd: 0.0001,
          },
        }
      },
    },
  })

  const agent = createAgent({
    router,
    model: 'default',
    systemPrompt: 'You are a helpful test agent.',
  })

  return { agent, observedUserMessages }
}

function createMockSandbox(id = 'sbx_test'): {
  sandbox: SandboxAdapter
  fs: AgentWorkspaceFS
  writes: Array<{ path: string; content: string | Uint8Array; contentType?: string }>
} {
  const innerFs = createMemoryWorkspaceFS()
  const writes: Array<{ path: string; content: string | Uint8Array; contentType?: string }> = []
  const trackedFs: AgentWorkspaceFS = {
    read: (p, o) => innerFs.read(p, o),
    edit: (p, e) => innerFs.edit(p, e),
    list: (d, o) => innerFs.list(d, o),
    stat: (p) => innerFs.stat(p),
    delete: (p) => innerFs.delete(p),
    async write(p, content, o) {
      writes.push({ path: p, content, contentType: o?.contentType })
      return innerFs.write(p, content, o)
    },
  }

  const sandbox: SandboxAdapter = {
    id,
    fs: trackedFs,
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }
    },
    async destroy() {},
  }

  return { sandbox, fs: trackedFs, writes }
}

describe('Agent file uploads, chat attachments, and AbortSignal SSE cancellation', () => {
  it('uploads multiple files via multipart/form-data and application/json (utf8 & base64) into WorkspaceFS and mirrors to SandboxAdapter.fs', async () => {
    const { agent } = createMockAgent()
    const workspaceFs = createMemoryWorkspaceFS()
    const workspaceWrites: Array<{ path: string; content: string | Uint8Array }> = []
    const trackedWorkspaceFs: AgentWorkspaceFS = {
      ...workspaceFs,
      async write(p, content, o) {
        workspaceWrites.push({ path: p, content })
        return workspaceFs.write(p, content, o)
      },
    }
    const { sandbox, fs: sandboxFs, writes: sandboxWrites } = createMockSandbox('sbx_alice')

    const handler = createAgentHttpHandler(agent, {
      basePath: '/api/agent',
      resolveActorKey: (req) => req.headers.get('x-actor-id'),
      resolveWorkspaceFs: () => trackedWorkspaceFs,
      resolveSandbox: () => sandbox,
    })

    // 1. multipart/form-data with multiple files across `file` and `files` fields
    const form = new FormData()
    form.append('file', new File(['sku,price\nA1,19.99\n'], 'feed.csv', { type: 'text/csv' }))
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    form.append('files', new File([pngBytes], 'logo.png', { type: 'image/png' }))

    const mpRes = await handler(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: { 'x-actor-id': 'user:alice' },
        body: form,
      }),
    )
    expect(mpRes.status).toBe(201)
    const mpJson = (await mpRes.json()) as { ok: boolean; files: AgentUploadedFile[] }
    expect(mpJson.ok).toBe(true)
    expect(mpJson.files).toHaveLength(2)
    expect(mpJson.files[0]).toEqual({
      path: 'uploads/feed.csv',
      name: 'feed.csv',
      mimeType: 'text/csv',
      size: 19,
      mirroredToSandbox: true,
    })
    expect(mpJson.files[1]).toEqual({
      path: 'uploads/logo.png',
      name: 'logo.png',
      mimeType: 'image/png',
      size: 8,
      mirroredToSandbox: true,
    })

    // Verify UTF-8 text stored as string and binary PNG stored as Uint8Array in both WorkspaceFS and SandboxFS
    expect(typeof workspaceWrites[0].content).toBe('string')
    expect(workspaceWrites[1].content).toBeInstanceOf(Uint8Array)
    expect(Array.from(workspaceWrites[1].content as Uint8Array)).toEqual(Array.from(pngBytes))
    expect(sandboxWrites).toHaveLength(2)
    expect(sandboxWrites[0].path).toBe('uploads/feed.csv')
    expect(sandboxWrites[1].path).toBe('uploads/logo.png')
    expect((await workspaceFs.read('uploads/feed.csv')).content).toBe('sku,price\nA1,19.99\n')
    expect((await sandboxFs.read('uploads/feed.csv')).content).toBe('sku,price\nA1,19.99\n')

    // 2. application/json with utf8 & base64
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])
    const pdfBase64 = Buffer.from(pdfBytes).toString('base64')

    const jsonRes = await handler(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-actor-id': 'user:alice',
        },
        body: JSON.stringify({
          files: [
            {
              filename: 'notes.md',
              content: '# Summary\nAll good.',
              contentType: 'text/markdown',
              encoding: 'utf8',
            },
            {
              filename: 'invoice.pdf',
              content: pdfBase64,
              contentType: 'application/pdf',
              encoding: 'base64',
            },
          ],
        }),
      }),
    )
    expect(jsonRes.status).toBe(201)
    const jsonBody = (await jsonRes.json()) as { ok: boolean; files: AgentUploadedFile[] }
    expect(jsonBody.ok).toBe(true)
    expect(jsonBody.files).toEqual([
      {
        path: 'uploads/notes.md',
        name: 'notes.md',
        mimeType: 'text/markdown',
        size: 19,
        mirroredToSandbox: true,
      },
      {
        path: 'uploads/invoice.pdf',
        name: 'invoice.pdf',
        mimeType: 'application/pdf',
        size: 8,
        mirroredToSandbox: true,
      },
    ])
    expect((await workspaceFs.read('uploads/notes.md')).content).toBe('# Summary\nAll good.')
    expect((await sandboxFs.read('uploads/notes.md')).content).toBe('# Summary\nAll good.')
    expect(workspaceWrites[3].content).toBeInstanceOf(Uint8Array)
    expect(Array.from(workspaceWrites[3].content as Uint8Array)).toEqual(Array.from(pdfBytes))

    // 3. Single-file JSON shorthand `{ filename, content }`
    const singleRes = await handler(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor-id': 'user:alice' },
        body: JSON.stringify({ filename: 'template.liquid', content: '{{ product.title }}' }),
      }),
    )
    expect(singleRes.status).toBe(201)
    const singleJson = (await singleRes.json()) as { ok: boolean; files: AgentUploadedFile[] }
    expect(singleJson.files[0].path).toBe('uploads/template.liquid')
    expect((await workspaceFs.read('uploads/template.liquid')).content).toBe('{{ product.title }}')
  })

  it('enforces filename sanitization, size limits (413), file count limits (400), 501 when unconfigured, and strict tenant isolation', async () => {
    const { agent } = createMockAgent()

    // Unconfigured workspaceFs + sandbox -> HTTP 501 WORKSPACE_FS_NOT_CONFIGURED
    const unconfigured = createAgentHandlers(agent, {
      resolveActorKey: (req) => req.headers.get('x-actor-id'),
    })
    const res501 = await unconfigured.handleFiles(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor-id': 'user:alice' },
        body: JSON.stringify({ filename: 'a.txt', content: 'hi' }),
      }),
    )
    expect(res501.status).toBe(501)
    expect((await res501.json()) as { ok: boolean; error: string }).toMatchObject({
      ok: false,
      error: 'WORKSPACE_FS_NOT_CONFIGURED',
    })

    // Tenant-isolated workspaces map keyed by resolved actorKey (never shared 'default')
    const tenantWorkspaces = new Map<string, AgentWorkspaceFS>()
    const seenActors: string[] = []
    const getTenantFs = (actorKey: string): AgentWorkspaceFS => {
      seenActors.push(actorKey)
      let fs = tenantWorkspaces.get(actorKey)
      if (!fs) {
        fs = createMemoryWorkspaceFS()
        tenantWorkspaces.set(actorKey, fs)
      }
      return fs
    }

    const handlers = createAgentHandlers(agent, {
      resolveActorKey: (req) => req.headers.get('x-actor-id'),
      resolveWorkspaceFs: (actor) => getTenantFs(actor.actorKey),
      maxUploadBytes: 32,
      maxUploadsPerRequest: 2,
    })

    // 1. Filename sanitization: strips ../../etc/passwd -> uploads/passwd, null bytes, leading dots
    const sanitizeRes = await handlers.handleFiles(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor-id': 'visitor:one' },
        body: JSON.stringify({
          files: [
            { filename: '../../etc/passwd', content: 'safe-content' },
            { filename: '\u0000...hidden..file.txt', content: 'clean' },
          ],
        }),
      }),
    )
    expect(sanitizeRes.status).toBe(201)
    const sanitizeBody = (await sanitizeRes.json()) as { ok: boolean; files: AgentUploadedFile[] }
    expect(sanitizeBody.files[0].path).toBe('uploads/passwd')
    expect(sanitizeBody.files[1].path).toBe('uploads/hidden.file.txt')
    expect(sanitizeBody.files[0].mirroredToSandbox).toBeUndefined()

    // 2. Empty upload -> 400 NO_FILES_PROVIDED
    const emptyRes = await handlers.handleFiles(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor-id': 'visitor:one' },
        body: JSON.stringify({ files: [] }),
      }),
    )
    expect(emptyRes.status).toBe(400)
    expect((await emptyRes.json()) as { error: string }).toMatchObject({
      ok: false,
      error: 'NO_FILES_PROVIDED',
    })

    // 3. Too many files -> 400 TOO_MANY_FILES
    const tooManyRes = await handlers.handleFiles(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor-id': 'visitor:one' },
        body: JSON.stringify({
          files: [
            { filename: '1.txt', content: 'a' },
            { filename: '2.txt', content: 'b' },
            { filename: '3.txt', content: 'c' },
          ],
        }),
      }),
    )
    expect(tooManyRes.status).toBe(400)
    expect((await tooManyRes.json()) as { error: string }).toMatchObject({
      ok: false,
      error: 'TOO_MANY_FILES',
    })

    // 4. File too large -> 413 FILE_TOO_LARGE
    const tooLargeRes = await handlers.handleFiles(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor-id': 'visitor:one' },
        body: JSON.stringify({
          filename: 'big.txt',
          content: 'x'.repeat(33),
        }),
      }),
    )
    expect(tooLargeRes.status).toBe(413)
    expect((await tooLargeRes.json()) as { error: string }).toMatchObject({
      ok: false,
      error: 'FILE_TOO_LARGE',
    })

    // 5. Tenant isolation: visitor:two uploads to a completely separate WorkspaceFS
    const visitorTwoRes = await handlers.handleFiles(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor-id': 'visitor:two' },
        body: JSON.stringify({ filename: 'secret.txt', content: 'visitor-two-only' }),
      }),
    )
    expect(visitorTwoRes.status).toBe(201)

    const fsOne = tenantWorkspaces.get('visitor:one')!
    const fsTwo = tenantWorkspaces.get('visitor:two')!
    expect(await fsOne.stat('uploads/passwd')).not.toBeNull()
    expect(await fsOne.stat('uploads/secret.txt')).toBeNull()
    expect(await fsTwo.stat('uploads/secret.txt')).not.toBeNull()
    expect(await fsTwo.stat('uploads/passwd')).toBeNull()
    expect(seenActors).not.toContain('default')
  })

  it('injects <attached_files> context block in POST /api/agent/chat and blocks traversal or oversized attachment lists', async () => {
    const { agent, observedUserMessages } = createMockAgent()
    const handler = createAgentHttpHandler(agent, {
      basePath: '/api/agent',
      resolveActorKey: (req) => req.headers.get('x-actor-id'),
    })

    // 1. Valid attachments inject structured <attached_files> block
    const attachments: AgentAttachmentRef[] = [
      {
        path: 'uploads/feed.csv',
        name: 'feed.csv',
        mimeType: 'text/csv',
        size: 1234,
      },
      {
        path: 'uploads/spec.md',
      },
    ]
    const chatRes = await handler(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor-id': 'user:alice' },
        body: JSON.stringify({
          prompt: 'Summarize the attached files.',
          attachments,
        }),
      }),
    )
    expect(chatRes.status).toBe(200)
    expect(observedUserMessages).toHaveLength(1)
    expect(observedUserMessages[0]).toBe(
      [
        '<attached_files>',
        '- path: uploads/feed.csv (name: feed.csv, mime: text/csv, size: 1234 bytes)',
        '- path: uploads/spec.md',
        '</attached_files>',
        'Use `fs_read` (or sandbox `/workspace/<path>` with `bash_exec` if available) to inspect attached files before answering.',
        '',
        'Summarize the attached files.',
      ].join('\n'),
    )

    // 2. Traversal path -> 400 INVALID_ATTACHMENT_PATH
    for (const badPath of ['../etc/passwd', '/etc/passwd', 'uploads/../../secret.env', 'a\u0000b']) {
      const badRes = await handler(
        new Request('https://app.example/api/agent/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-actor-id': 'user:alice' },
          body: JSON.stringify({
            prompt: 'Read this',
            attachments: [{ path: badPath }],
          }),
        }),
      )
      expect(badRes.status).toBe(400)
      const errJson = (await badRes.json()) as { ok: boolean; error: string }
      expect(errJson.ok).toBe(false)
      expect(errJson.error).toBe('INVALID_ATTACHMENT_PATH')
    }

    // 3. >10 attachments -> 400 TOO_MANY_ATTACHMENTS
    const tooManyAttachments = Array.from({ length: 11 }, (_, i) => ({
      path: `uploads/file-${i}.txt`,
    }))
    const tooManyRes = await handler(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-actor-id': 'user:alice' },
        body: JSON.stringify({
          prompt: 'Too many',
          attachments: tooManyAttachments,
        }),
      }),
    )
    expect(tooManyRes.status).toBe(400)
    expect((await tooManyRes.json()) as { error: string }).toMatchObject({
      ok: false,
      error: 'TOO_MANY_ATTACHMENTS',
    })
  })

  it('closes SSE stream cleanly on AbortController.abort() without unhandled promise rejections', async () => {
    const unhandledRejections: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      let abortedInsideTransport = false
      const { agent } = createMockAgent({
        async *streamHandler(req) {
          yield { type: 'text_delta', text: 'chunk-1' }
          await new Promise<void>((_, reject) => {
            const onAbort = () => {
              abortedInsideTransport = true
              const err = new Error('The operation was aborted')
              err.name = 'AbortError'
              reject(err)
            }
            if (req.signal?.aborted) {
              onAbort()
              return
            }
            req.signal?.addEventListener('abort', onAbort, { once: true })
          })
        },
      })

      const handlers = createAgentHandlers(agent, {
        defaultStream: true,
        resolveActorKey: (req) => req.headers.get('x-actor-id'),
      })

      const controller = new AbortController()
      const sseRes = await handlers.handleChat(
        new Request('https://app.example/api/agent/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-actor-id': 'user:alice' },
          body: JSON.stringify({ prompt: 'Stream something long', stream: true }),
          signal: controller.signal,
        }),
      )
      expect(sseRes.status).toBe(200)
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream')

      const receivedTypes: string[] = []
      for await (const ev of parseAgentSseStream(sseRes)) {
        receivedTypes.push(ev.type)
        if (ev.type === 'text_delta') {
          controller.abort()
        }
      }

      // Allow microtasks / timers to settle to catch any latent unhandled rejections
      await new Promise((r) => setTimeout(r, 25))

      expect(receivedTypes).toContain('run_start')
      expect(receivedTypes).toContain('text_delta')
      expect(receivedTypes).not.toContain('error')
      expect(abortedInsideTransport).toBe(true)
      expect(unhandledRejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
