import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AiRouter, type ChatGatewayTurnRequest } from '@aisaaskit/kit/ai'
import {
  createAgent,
  createAgentHttpHandler,
  defineAgentTool,
  parseAgentSseStream,
} from '../agent.js'
import {
  createE2BSandboxAdapter,
  createSandboxTools,
  type E2BSandboxLike,
  type SandboxAdapter,
} from '../sandbox.js'
import { createMemoryWorkspaceFS } from '../workspace-fs.js'

describe('Production lazySandbox lifecycle & durable workspace output persistence', () => {
  it('never wakes the sandbox on upload, file listing, download, pure-edge tools, or awaiting approval; mirrors uploads right before approved bash_exec, persists outputs back to workspaceFs, and serves downloads after sandbox destroy()', async () => {
    const workspaceFs = createMemoryWorkspaceFS()
    let sandboxFs = createMemoryWorkspaceFS()
    let resolveSandboxCalls = 0
    let sandboxExecCalls = 0
    let sandboxDestroyCalls = 0

    const sandbox: SandboxAdapter = {
      id: 'sbx-prod-lazy',
      get fs() {
        return sandboxFs
      },
      async exec(command) {
        sandboxExecCalls += 1
        // Verify upload was lazily mirrored into sandbox right before exec
        const uploaded = await sandboxFs.read('uploads/prices.csv')
        expect(uploaded.content).toBe('sku,price\nA1,10\nA2,25\n')
        await sandboxFs.write('outputs/report.txt', `ran:${command}|sum=35`, {
          contentType: 'text/plain',
        })
        return {
          exitCode: 0,
          stdout: 'sum=35\n',
          stderr: '',
          durationMs: 4,
          timedOut: false,
        }
      },
      async destroy() {
        sandboxDestroyCalls += 1
        // Wipe sandbox filesystem completely (simulating ephemeral VM teardown or 1h TTL GC)
        sandboxFs = createMemoryWorkspaceFS()
      },
    }

    let turn = 0
    const nextTurn = async (_req: ChatGatewayTurnRequest) => {
      turn += 1
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'tc_edge_1', name: 'edge_write', arguments: { text: 'draft-v1' } }],
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.0001,
        }
      }
      if (turn === 2) {
        return {
          content: 'Draft saved on edge.',
          toolCalls: [],
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.0001,
        }
      }
      if (turn === 3) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_bash_1',
              name: 'bash_exec',
              arguments: { command: 'python3 sum.py' },
            },
          ],
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.0001,
        }
      }
      return {
        content: 'Computed sum=35 and saved outputs/report.txt.',
        toolCalls: [],
        tokensIn: 10,
        tokensOut: 5,
        costUsd: 0.0001,
      }
    }
    const router = new AiRouter({
      projectId: 'proj_lazy',
      env: 'production',
      routes: {
        default: {
          primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' },
          fallbacks: [],
        },
      },
      onUsageCost: () => undefined,
      chatTransport: {
        invokeTurn: nextTurn,
        async *streamTurn(req) {
          const out = await nextTurn(req)
          if (out.content) yield { type: 'text_delta', text: out.content }
          yield { type: 'complete', output: out }
        },
      },
    })

    const edgeWriteTool = defineAgentTool({
      name: 'edge_write',
      description: 'Write a note directly in edge workspaceFs',
      parameters: z.object({ text: z.string() }),
      async execute({ text }) {
        await workspaceFs.write('drafts/note.txt', text)
        return { ok: true }
      },
    })

    const bashTool = createSandboxTools(sandbox, { requireExecApproval: true }).find(
      (t) => t.name === 'bash_exec',
    )!

    const agent = createAgent({
      router,
      model: 'default',
      tools: [edgeWriteTool, bashTool],
    })

    const resolveSandboxSpy = vi.fn(() => {
      resolveSandboxCalls += 1
      return sandbox
    })

    const handler = createAgentHttpHandler(agent, {
      basePath: '/api/agent',
      lazySandbox: true,
      destroySandboxAfterBatch: true,
      resolveActorKey: () => 'user:prod-1',
      resolveWorkspaceFs: () => workspaceFs,
      resolveSandbox: resolveSandboxSpy,
    })

    // 1. Upload file -> stored ONLY in workspaceFs, 0 sandbox wake-ups
    const uploadRes = await handler(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filename: 'prices.csv', content: 'sku,price\nA1,10\nA2,25\n' }),
      }),
    )
    expect(uploadRes.status).toBe(201)
    expect(resolveSandboxCalls).toBe(0)
    expect(await sandboxFs.stat('uploads/prices.csv')).toBeNull()

    // 2. Listing uploads & outputs -> 0 sandbox wake-ups
    const listUp = await handler(new Request('https://app.example/api/agent/files?dir=uploads'))
    expect(listUp.status).toBe(200)
    const listOutBefore = await handler(
      new Request('https://app.example/api/agent/files?dir=outputs'),
    )
    expect(listOutBefore.status).toBe(200)
    expect(resolveSandboxCalls).toBe(0)

    // 3. Pure-edge mutating tool turn -> 0 sandbox wake-ups
    const edgeChatRes = await handler(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'Save a draft', stream: false }),
      }),
    )
    expect(edgeChatRes.status).toBe(200)
    expect(resolveSandboxCalls).toBe(0)
    expect(sandboxExecCalls).toBe(0)

    // 4. Turn that requests bash_exec pauses for approval -> STILL 0 sandbox wake-ups while awaiting approval!
    const bashChatRes = await handler(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'Run python on prices.csv', stream: false }),
      }),
    )
    expect(bashChatRes.status).toBe(200)
    const bashChatJson = (await bashChatRes.json()) as {
      sessionId: string
      stopReason: string
    }
    expect(bashChatJson.stopReason).toBe('awaiting_approval')
    expect(resolveSandboxCalls).toBe(0)
    expect(sandboxExecCalls).toBe(0)

    // 5. User approves bash_exec -> lazily mirrors uploads, executes, persists outputs/report.txt to workspaceFs, and destroys ephemeral sandbox
    const approveRes = await handler(
      new Request('https://app.example/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({
          sessionId: bashChatJson.sessionId,
          decisions: { tc_bash_1: { approved: true, scope: 'once' } },
          stream: true,
        }),
      }),
    )
    expect(approveRes.status).toBe(200)
    const events: string[] = []
    for await (const ev of parseAgentSseStream(approveRes)) {
      events.push(ev.type)
    }
    expect(events).toContain('file_created')
    expect(sandboxExecCalls).toBe(1)
    expect(sandboxDestroyCalls).toBe(1)
    // Sandbox is now completely wiped
    expect(await sandboxFs.stat('outputs/report.txt')).toBeNull()

    // 6. After sandbox destruction, listing & downloading outputs still succeed from durable workspaceFs with 0 new sandbox wake-ups
    const callsAfterBatch = resolveSandboxCalls
    const listOutAfter = await handler(
      new Request('https://app.example/api/agent/files?dir=outputs'),
    )
    expect(listOutAfter.status).toBe(200)
    const listJson = (await listOutAfter.json()) as { files: Array<{ path: string }> }
    expect(listJson.files.map((f) => f.path)).toEqual(['outputs/report.txt'])

    const dlRes = await handler(
      new Request(
        'https://app.example/api/agent/files/download?path=outputs%2Freport.txt',
      ),
    )
    expect(dlRes.status).toBe(200)
    expect(await dlRes.text()).toBe('ran:python3 sum.py|sum=35')
    expect(resolveSandboxCalls).toBe(callsAfterBatch)
  })

  it('re-creates E2B VM across consecutive destroySandboxAfterBatch turns, cleans up VM on tool errors, and re-syncs equal-size overwritten uploads', async () => {
    const workspaceFs = createMemoryWorkspaceFS()
    let vmSeq = 0
    let vmKills = 0
    const killedIds = new Set<string>()
    const seenUploadContents: string[] = []

    const createEphemeralE2B = (): E2BSandboxLike => {
      vmSeq += 1
      const id = `e2b-vm-${vmSeq}`
      const mem = new Map<string, Uint8Array>()
      const enc = new TextEncoder()
      const dec = new TextDecoder()
      const assertAlive = () => {
        if (killedIds.has(id)) throw new Error(`VM ${id} already killed!`)
      }
      return {
        sandboxId: id,
        commands: {
          async run(cmd) {
            assertAlive()
            if (cmd.includes('explode')) {
              throw new Error('simulated_unhandled_sandbox_crash')
            }
            const up = mem.get('/workspace/uploads/data.csv')
            seenUploadContents.push(up ? dec.decode(up) : '<missing>')
            return { exitCode: 0, stdout: `${id}:${cmd}`, stderr: '' }
          },
        },
        files: {
          async read(p, opts) {
            assertAlive()
            const v = mem.get(p)
            if (!v) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
            return opts?.format === 'bytes' ? v : dec.decode(v)
          },
          async write(p, data) {
            assertAlive()
            mem.set(p, typeof data === 'string' ? enc.encode(data) : new Uint8Array(data))
          },
          async list() {
            assertAlive()
            return [...mem.entries()].map(([p, b]) => ({
              name: p.split('/').pop()!,
              path: p,
              type: 'file' as const,
              size: b.byteLength,
            }))
          },
          async exists(p) {
            assertAlive()
            return mem.has(p)
          },
          async remove(p) {
            assertAlive()
            mem.delete(p)
          },
        },
        async kill() {
          vmKills += 1
          killedIds.add(id)
          return true
        },
      }
    }

    const adapter = createE2BSandboxAdapter({
      sandboxId: 'e2b-multi-step',
      sandbox: async () => createEphemeralE2B(),
    })

    let turn = 0
    const invoke = async (_req: ChatGatewayTurnRequest) => {
      turn += 1
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'tc_1', name: 'bash_exec', arguments: { command: 'step-1' } }],
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.0001,
        }
      }
      if (turn === 2) {
        return {
          content: '',
          toolCalls: [{ id: 'tc_2', name: 'bash_exec', arguments: { command: 'step-2' } }],
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.0001,
        }
      }
      if (turn === 3) {
        return { content: 'Both steps finished.', toolCalls: [], tokensIn: 10, tokensOut: 5, costUsd: 0.0001 }
      }
      if (turn === 4) {
        return {
          content: '',
          toolCalls: [{ id: 'tc_3', name: 'bash_exec', arguments: { command: 'explode' } }],
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.0001,
        }
      }
      return { content: 'Handled failure.', toolCalls: [], tokensIn: 10, tokensOut: 5, costUsd: 0.0001 }
    }

    const router = new AiRouter({
      projectId: 'proj_e2b_regen',
      env: 'production',
      routes: { default: { primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' }, fallbacks: [] } },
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

    const agent = createAgent({
      router,
      model: 'default',
      tools: createSandboxTools(adapter, { requireExecApproval: true }),
    })
    const handler = createAgentHttpHandler(agent, {
      basePath: '/api/agent',
      resolveActorKey: () => 'actor-multi',
      resolveWorkspaceFs: () => workspaceFs,
      resolveSandbox: () => adapter,
      lazySandbox: true,
      destroySandboxAfterBatch: true,
    })

    // Upload initial equal-length file
    await workspaceFs.write('uploads/data.csv', 'A=100')

    // Turn 1 pauses for tc_1
    const c1 = (await (
      await handler(
        new Request('https://app.example/api/agent/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'sess-e2b-multi', prompt: 'run 2 steps', stream: false }),
        }),
      )
    ).json()) as { stopReason: string }
    expect(c1.stopReason).toBe('awaiting_approval')
    expect(vmSeq).toBe(0)

    // Approve tc_1 with scope='session' -> runs tc_1 (destroys vm-1) -> uploads/data.csv taints session so tc_2 pauses for explicit approval, then approving tc_2 boots vm-2 (NOT killed vm-1!)
    const a1 = await handler(
      new Request('https://app.example/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-e2b-multi',
          decisions: { tc_1: { approved: true, scope: 'session' } },
          stream: false,
        }),
      }),
    )
    expect(a1.status).toBe(200)
    const a1Json = (await a1.json()) as { stopReason: string }
    expect(a1Json.stopReason).toBe('awaiting_approval')
    expect(vmSeq).toBe(1)
    expect(vmKills).toBe(1)

    const a2 = await handler(
      new Request('https://app.example/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-e2b-multi',
          decisions: { tc_2: { approved: true, scope: 'once' } },
          stream: false,
        }),
      }),
    )
    expect(a2.status).toBe(200)
    expect(vmSeq).toBe(2)
    expect(vmKills).toBe(2)
    expect(seenUploadContents).toEqual(['A=100', 'A=100'])

    // Even when bash_exec crashes inside sandbox, finally block MUST still destroy vm-3
    const c2 = await handler(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-e2b-multi', prompt: 'trigger crash', stream: false }),
      }),
    )
    expect(c2.status).toBe(200)
    const a3 = await handler(
      new Request('https://app.example/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'sess-e2b-multi',
          decisions: { tc_3: { approved: true, scope: 'once' } },
          stream: false,
        }),
      }),
    )
    expect(a3.status).toBe(200)
    expect(vmSeq).toBe(3)
    expect(vmKills).toBe(3)

    // Persistent sandbox (destroySandboxAfterBatch: false): overwriting equal-size file MUST re-mirror!
    const longLivedFs = createMemoryWorkspaceFS()
    let observedInPersistent = ''
    const persistentSbx: SandboxAdapter = {
      id: 'sbx-persistent-sync',
      fs: longLivedFs,
      async exec() {
        observedInPersistent = (await longLivedFs.read('uploads/data.csv')).content
        return { exitCode: 0, stdout: observedInPersistent, stderr: '', durationMs: 1, timedOut: false }
      },
      async destroy() {},
    }
    let pTurn = 0
    const pRouter = new AiRouter({
      projectId: 'proj_sync_eq',
      env: 'production',
      routes: { default: { primary: { provider: 'openai', model: 'gpt-4o-mini', tier: 'L1' }, fallbacks: [] } },
      onUsageCost: () => undefined,
      chatTransport: {
        invokeTurn: async () => {
          pTurn += 1
          if (pTurn % 2 === 1) {
            return {
              content: '',
              toolCalls: [{ id: `tc_p_${pTurn}`, name: 'bash_exec', arguments: { command: 'read' } }],
              tokensIn: 5,
              tokensOut: 5,
              costUsd: 0.0001,
            }
          }
          return { content: 'done', toolCalls: [], tokensIn: 5, tokensOut: 5, costUsd: 0.0001 }
        },
      },
    })
    const pAgent = createAgent({
      router: pRouter,
      model: 'default',
      tools: createSandboxTools(persistentSbx, { requireExecApproval: false }),
    })
    const pHandler = createAgentHttpHandler(pAgent, {
      basePath: '/api/agent',
      resolveActorKey: () => 'actor-sync',
      resolveWorkspaceFs: () => workspaceFs,
      resolveSandbox: () => persistentSbx,
      lazySandbox: true,
      destroySandboxAfterBatch: false,
    })

    await workspaceFs.write('uploads/data.csv', 'A=100')
    await pHandler(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-sync', prompt: 'first', stream: false }),
      }),
    )
    expect(observedInPersistent).toBe('A=100')

    // Overwrite with equal byte length (5 bytes -> 5 bytes) after brief tick so updatedAt advances
    await new Promise((r) => setTimeout(r, 15))
    await workspaceFs.write('uploads/data.csv', 'A=200')
    await pHandler(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-sync', prompt: 'second', stream: false }),
      }),
    )
    expect(observedInPersistent).toBe('A=200')
  })
})
