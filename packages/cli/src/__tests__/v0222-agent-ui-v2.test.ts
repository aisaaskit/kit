import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'

let root = ''
let appDir = ''
let agentChatTsx = ''
let copilotPageTsx = ''
let serverSrc = ''
let routesScaffolded: string[] = []

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'aisaas-v0222-agent-ui-'))
  appDir = join(root, 'demo-app')
  const init = await runCli(['project', 'init', 'Demo App', '--template', 'tool-first', '--dir', appDir, '--json'])
  expect(init.exitCode).toBe(EXIT_CODES.OK)
  const add = await runCli(['project', 'add', 'agent', '--with-sandbox', '--dir', appDir, '--json'])
  expect(add.exitCode).toBe(EXIT_CODES.OK)
  routesScaffolded = (JSON.parse(add.stdout).data as { routes_scaffolded: string[] }).routes_scaffolded
  agentChatTsx = readFileSync(join(appDir, 'web', 'src', 'components', 'AgentChat.tsx'), 'utf8')
  copilotPageTsx = readFileSync(join(appDir, 'web', 'src', 'pages', 'CopilotPage.tsx'), 'utf8')
  serverSrc = readFileSync(join(appDir, 'server', 'agent.ts'), 'utf8')
}, 60_000)

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('v0.2.22 Agent Protocol v2 React UI scaffold', () => {
  it('scaffolds pure React AgentChat.tsx + CopilotPage.tsx with zero inline scripts and full Protocol v2 routes', () => {
    expect(routesScaffolded).toEqual([
      '/api/agent/chat',
      '/api/agent/approve',
      '/api/agent/sessions/:id',
      '/api/agent/files',
      '/api/agent/files/download',
      '/api/agent/sessions',
    ])
    expect(agentChatTsx).not.toMatch(/<script\b/i)
    expect(agentChatTsx).not.toContain('dangerouslySetInnerHTML')
    expect(agentChatTsx).toContain('data-agent-chat="true"')
    expect(copilotPageTsx).toContain('<AgentChat')
    expect(serverSrc).toContain("app.all('/api/agent/*'")
  })

  it('implements SSE streaming, Last-Event-ID reconnect, AbortController + cancel endpoint, and HITL approvals', () => {
    expect(agentChatTsx).toContain('text/event-stream')
    expect(agentChatTsx).toContain('Last-Event-ID')
    expect(agentChatTsx).toContain('/runs/')
    expect(agentChatTsx).toContain('/events')
    expect(agentChatTsx).toContain('/cancel')
    expect(agentChatTsx).toContain('AbortController')
    expect(agentChatTsx).toContain('approval.required')
    expect(agentChatTsx).toContain('Always Allow')
    expect(agentChatTsx).toContain('Edit Args')
    expect(agentChatTsx).toContain('Deny')
  })

  it('implements file uploads, Output Files Panel, safe Markdown/GFM tables, and session switcher', () => {
    expect(agentChatTsx).toContain('FormData')
    expect(agentChatTsx).toContain('data-agent-file-input')
    expect(agentChatTsx).toContain('data-agent-attachments')
    expect(agentChatTsx).toContain('data-agent-stop')
    expect(agentChatTsx).toContain('data-agent-sessions')
    expect(agentChatTsx).toContain('aria-label="Conversation history"')
    expect(agentChatTsx).toContain('agent-table-wrap')
    expect(agentChatTsx).toContain('summarizeToolArgs')
  })
})

describe('B05 stop/cancel state consistency', () => {
  it('Stop sends the cancel (with sessionId) before closing the stream and only shows Stopped when the server confirms', async () => {
    const start = agentChatTsx.indexOf('const handleStop = useCallback(')
    const end = agentChatTsx.indexOf('const handleApprovalDecision', start)
    const stopFn = agentChatTsx.slice(start, end)
    expect(start).toBeGreaterThan(-1)
    expect(stopFn.indexOf('await requestAgentRunCancel(')).toBeGreaterThan(-1)
    expect(stopFn.indexOf('await requestAgentRunCancel(')).toBeLessThan(stopFn.indexOf('controller?.abort()'))
    // Catch on local abort must NOT unconditionally mark the message as stopped.
    const catchStart = agentChatTsx.indexOf('if (controller.signal.aborted) {')
    const catchEnd = agentChatTsx.indexOf('} else {', catchStart)
    expect(catchStart).toBeGreaterThan(-1)
    expect(agentChatTsx.slice(catchStart, catchEnd)).not.toContain('stopped: true')
    expect(agentChatTsx).not.toContain("setStatusLabel('Stopped')\n          setMessages")

    // Execute the actual scaffolded resolveAgentCancelOutcome & requestAgentRunCancel functions
    // extracted from AgentChat.tsx across network error, 404, 500, 202 cancelling, 202 cancel_requested,
    // 200 already_finished, 200 cancelled, and concurrent natural finish.
    const helperStart = agentChatTsx.indexOf('export interface AgentCancelOutcome')
    const helperEnd = agentChatTsx.indexOf('function getOrCreateVisitorId()')
    expect(helperStart).toBeGreaterThan(-1)
    expect(helperEnd).toBeGreaterThan(helperStart)
    const helperTs = `type AgentPhase = 'idle' | 'thinking' | 'tool' | 'approval' | 'error' | 'stopped'\n${agentChatTsx.slice(helperStart, helperEnd)}`
    const helperJs = ts.transpileModule(helperTs, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText
    const tmpHelperDir = mkdtempSync(join(tmpdir(), 'aisaas-b05-ui-helper-'))
    try {
      const helperPath = join(tmpHelperDir, 'cancel-helper.mjs')
      writeFileSync(helperPath, helperJs, 'utf8')
      const mod = (await import(pathToFileURL(helperPath).href)) as {
        requestAgentRunCancel: (params: {
          chatEndpoint: string
          runId: string | null
          sessionId: string
          headers: Record<string, string>
          fetchImpl?: typeof fetch
          wasNaturallyFinished?: () => boolean
        }) => Promise<{ phase: string; label: string; markStopped: boolean }>
      }

      const calls: Array<{ url: string; body: string }> = []
      const makeFetch = (status: number, body: Record<string, unknown>) =>
        (async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push({ url: String(input), body: String(init?.body ?? '') })
          return new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
          })
        }) as typeof fetch

      // 1. Confirmed cancel -> shows Stopped and marks message stopped
      const confirmed = await mod.requestAgentRunCancel({
        chatEndpoint: '/api/agent/chat',
        runId: 'run_1',
        sessionId: 'sess_1',
        headers: { 'Content-Type': 'application/json' },
        fetchImpl: makeFetch(200, { ok: true, runId: 'run_1', cancelled: true, status: 'cancelled', confirmed: true }),
      })
      expect(confirmed).toEqual({ phase: 'stopped', label: 'Stopped', markStopped: true })
      expect(calls[0]).toEqual({
        url: '/api/agent/runs/run_1/cancel',
        body: JSON.stringify({ sessionId: 'sess_1' }),
      })

      // 2. Network error -> NEVER shows Stopped
      const netErr = await mod.requestAgentRunCancel({
        chatEndpoint: '/api/agent/chat',
        runId: 'run_2',
        sessionId: 'sess_1',
        headers: { 'Content-Type': 'application/json' },
        fetchImpl: (async () => {
          throw new TypeError('Failed to fetch')
        }) as typeof fetch,
      })
      expect(netErr.label).not.toBe('Stopped')
      expect(netErr.label).toContain('run status unknown')
      expect(netErr.markStopped).toBe(false)

      // 3. 404 Not Found -> NEVER shows Stopped
      const notFound = await mod.requestAgentRunCancel({
        chatEndpoint: '/api/agent/chat',
        runId: 'run_3',
        sessionId: 'sess_1',
        headers: { 'Content-Type': 'application/json' },
        fetchImpl: makeFetch(404, { ok: false, code: 'NOT_FOUND' }),
      })
      expect(notFound.label).not.toBe('Stopped')
      expect(notFound.label).toContain('status unknown')
      expect(notFound.markStopped).toBe(false)

      // 4. 202 cancelling & 202 cancel_requested -> NEVER shows Stopped
      for (const pendingStatus of ['cancelling', 'cancel_requested'] as const) {
        const pending = await mod.requestAgentRunCancel({
          chatEndpoint: '/api/agent/chat',
          runId: 'run_4',
          sessionId: 'sess_1',
          headers: { 'Content-Type': 'application/json' },
          fetchImpl: makeFetch(202, { ok: true, runId: 'run_4', cancelled: false, status: pendingStatus, confirmed: false }),
        })
        expect(pending.label).not.toBe('Stopped')
        expect(pending.label).toContain('not yet confirmed')
        expect(pending.markStopped).toBe(false)
      }

      // 5. 200 already_finished -> idle, NOT Stopped
      const finished = await mod.requestAgentRunCancel({
        chatEndpoint: '/api/agent/chat',
        runId: 'run_5',
        sessionId: 'sess_1',
        headers: { 'Content-Type': 'application/json' },
        fetchImpl: makeFetch(200, { ok: true, runId: 'run_5', cancelled: false, status: 'already_finished' }),
      })
      expect(finished).toEqual({
        phase: 'idle',
        label: 'Run had already finished',
        markStopped: false,
      })

      // 6. Race: stream finishes naturally while cancel returns 404 -> idle, NOT Stopped
      let naturallyFinished = false
      const raced = await mod.requestAgentRunCancel({
        chatEndpoint: '/api/agent/chat',
        runId: 'run_6',
        sessionId: 'sess_1',
        headers: { 'Content-Type': 'application/json' },
        fetchImpl: (async () => {
          naturallyFinished = true
          return new Response(JSON.stringify({ ok: false, code: 'NOT_FOUND' }), { status: 404 })
        }) as typeof fetch,
        wasNaturallyFinished: () => naturallyFinished,
      })
      expect(raced).toEqual({
        phase: 'idle',
        label: 'Run had already finished',
        markStopped: false,
      })

      // 7. Disconnected & failed -> NEVER shows Stopped
      const disconnected = await mod.requestAgentRunCancel({
        chatEndpoint: '/api/agent/chat',
        runId: 'run_7',
        sessionId: 'sess_1',
        headers: { 'Content-Type': 'application/json' },
        fetchImpl: makeFetch(200, { ok: true, runId: 'run_7', cancelled: false, status: 'disconnected' }),
      })
      expect(disconnected.label).not.toBe('Stopped')
      expect(disconnected.markStopped).toBe(false)

      const failed = await mod.requestAgentRunCancel({
        chatEndpoint: '/api/agent/chat',
        runId: 'run_8',
        sessionId: 'sess_1',
        headers: { 'Content-Type': 'application/json' },
        fetchImpl: makeFetch(200, { ok: true, runId: 'run_8', cancelled: false, status: 'failed' }),
      })
      expect(failed.phase).toBe('error')
      expect(failed.label).not.toBe('Stopped')
      expect(failed.markStopped).toBe(false)
    } finally {
      rmSync(tmpHelperDir, { recursive: true, force: true })
    }
  })

  it('generated server/agent.ts cancels a live run from a separate request (shared handler set, per-request actor)', async () => {
    const modeARoot = mkdtempSync(join(tmpdir(), 'aisaas-b05-agent-'))
    const modeADir = join(modeARoot, 'b05-app')
    const packagesDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
    const moduleDir = join(modeADir, '.b05-runtime')
    const originalFetch = globalThis.fetch
    try {
      expect((await runCli(['project', 'init', 'B05 App', '--template', 'tool-first', '--dir', modeADir, '--json'])).exitCode).toBe(EXIT_CODES.OK)
      expect((await runCli(['project', 'add', 'agent', '--dir', modeADir, '--json'])).exitCode).toBe(EXIT_CODES.OK)
      const src = readFileSync(join(modeADir, 'server', 'agent.ts'), 'utf8')
      expect(src).not.toContain('resolveActorKey: () => actorOwnerId')
      const js = ts.transpileModule(src, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText
      // Symlink workspace packages into modeADir/node_modules so @aisaaskit/{core,kit,agent} resolve cleanly.
      const scopeDir = join(modeADir, 'node_modules', '@aisaaskit')
      mkdirSync(scopeDir, { recursive: true })
      for (const pkg of ['core', 'kit', 'agent']) {
        symlinkSync(join(packagesDir, pkg), join(scopeDir, pkg), 'dir')
      }
      const zodCandidate = [
        join(packagesDir, 'kit', 'node_modules', 'zod'),
        join(packagesDir, '..', 'node_modules', 'zod'),
      ].find((p) => existsSync(p))
      if (zodCandidate) symlinkSync(zodCandidate, join(modeADir, 'node_modules', 'zod'), 'dir')
      mkdirSync(moduleDir, { recursive: true })
      const modulePath = join(moduleDir, 'agent.mjs')
      writeFileSync(modulePath, js, 'utf8')

      // Model gateway stub: hangs until aborted, records each LLM call and whether its signal aborted.
      const llmCalls: Array<{ aborted: boolean }> = []
      let notifyLlm!: () => void
      const llmStarted = new Promise<void>((r) => {
        notifyLlm = r
      })
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const call = { aborted: false }
        llmCalls.push(call)
        notifyLlm()
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          const onAbort = () => {
            call.aborted = true
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          }
          if (signal?.aborted) onAbort()
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      }) as typeof fetch

      const mod = (await import(pathToFileURL(modulePath).href)) as {
        registerAgentRoutes: (app: unknown, options?: unknown) => void
      }
      type RouteHandler = (c: unknown) => Promise<Response>
      const routes = new Map<string, RouteHandler>()
      const app = {
        post: (path: string, h: RouteHandler) => routes.set(`POST ${path}`, h),
        get: (path: string, h: RouteHandler) => routes.set(`GET ${path}`, h),
        all: (path: string, h: RouteHandler) => routes.set(`ALL ${path}`, h),
      }
      mod.registerAgentRoutes(app, {
        getSession: (c: { req: { raw: Request } }) => ({ accountId: c.req.raw.headers.get('x-test-user') ?? '' }),
      })
      const env = { AI_GATEWAY_URL: 'https://gw.test/v1', AI_API_KEY: 'sk-test-only' }
      const call = (key: string, url: string, body: unknown, user: string) =>
        routes.get(key)!({
          env,
          req: {
            raw: new Request(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-test-user': user },
              body: JSON.stringify(body),
            }),
          },
        })

      const chatRes = await call(
        'POST /api/agent/chat',
        'https://app.test/api/agent/chat',
        { prompt: 'long task', sessionId: 'sess_b05_gen', operationId: 'op_b05_gen', stream: true },
        'alice',
      )
      expect(chatRes.status).toBe(200)
      const streamText = chatRes.text()
      await llmStarted
      const llmCallsBeforeCancel = llmCalls.length

      const cancelKey = 'POST /api/agent/runs/:runId/cancel'
      const cancelUrl = 'https://app.test/api/agent/runs/op_b05_gen/cancel'
      const bob = await call(cancelKey, cancelUrl, { sessionId: 'sess_b05_gen' }, 'bob')
      expect([403, 404]).toContain(bob.status)
      expect(llmCalls.every((c) => !c.aborted)).toBe(true)

      const cancel = await call(cancelKey, cancelUrl, { sessionId: 'sess_b05_gen' }, 'alice')
      expect(cancel.status).toBe(200)
      expect(await cancel.json()).toEqual({
        ok: true,
        runId: 'op_b05_gen',
        cancelled: true,
        status: 'cancelled',
        confirmed: true,
      })
      expect(llmCalls[0]?.aborted).toBe(true)
      const sse = await streamText
      expect(sse).toContain('event: run_end')
      expect(sse).toMatch(/"cancelled":true/)
      expect(llmCalls.length).toBe(llmCallsBeforeCancel)

      const again = await call(cancelKey, cancelUrl, { sessionId: 'sess_b05_gen' }, 'alice')
      expect(again.status).toBe(200)
      expect(((await again.json()) as { status: string }).status).toBe('cancelled')
    } finally {
      globalThis.fetch = originalFetch
      rmSync(moduleDir, { recursive: true, force: true })
      rmSync(modeARoot, { recursive: true, force: true })
    }
  }, 90_000)

  it('B05 P1: AgentChat cancel timeout, natural-finish precedence over 202/500, stop inFlight lock + disabled button + stale runId guard, truncation exit, and handleNewSession cleanup', async () => {
    // 1. Source invariants for handleStop lock/disabled button, consumeSseStream truncation exit, and handleNewSession cleanup
    const stopStart = agentChatTsx.indexOf('const handleStop = useCallback(')
    const stopEnd = agentChatTsx.indexOf('const handleApprovalDecision', stopStart)
    const stopFn = agentChatTsx.slice(stopStart, stopEnd)
    expect(stopFn).toContain('cancelGuardRef.current.tryEnter()')
    expect(stopFn).toContain('setIsStopping(true)')
    expect(stopFn).toContain('setIsStopping(false)')
    expect(stopFn).toContain('activeRunIdRef.current')
    expect(agentChatTsx).toMatch(/data-agent-stop[\s\S]{0,160}disabled=\{isStopping\}/)

    const newSessStart = agentChatTsx.indexOf('const handleNewSession =')
    const newSessEnd = agentChatTsx.indexOf('const handleDeleteSession =', newSessStart)
    const newSessFn = agentChatTsx.slice(newSessStart, newSessEnd)
    expect(newSessFn).toContain('setActiveRunId(null)')
    expect(newSessFn).toContain('setPendingApproval(null)')

    // consumeSseStream exits busy state on truncation even without discoveredRunId && lastEventIdRef
    const sseStart = agentChatTsx.indexOf('const consumeSseStream = useCallback(')
    const sseEnd = agentChatTsx.indexOf('const sendMessage = useCallback(', sseStart)
    const sseFn = agentChatTsx.slice(sseStart, sseEnd)
    expect(sseFn).not.toContain(
      'if (!sawTerminal && !controller.signal.aborted && discoveredRunId && lastEventIdRef.current)',
    )
    expect(sseFn).toContain('if (!sawTerminal && !controller.signal.aborted)')

    // 2. Execute extracted cancel helpers: timeout, naturalFinish vs 202/500, stale runId guard
    const helperStart = agentChatTsx.indexOf('export interface AgentCancelOutcome')
    const helperEnd = agentChatTsx.indexOf('function getOrCreateVisitorId()')
    const helperTs = `type AgentPhase = 'idle' | 'thinking' | 'tool' | 'approval' | 'error' | 'stopped'\n${agentChatTsx.slice(helperStart, helperEnd)}`
    const helperJs = ts.transpileModule(helperTs, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText
    const tmpHelperDir = mkdtempSync(join(tmpdir(), 'aisaas-b05-p1-helper-'))
    try {
      const helperPath = join(tmpHelperDir, 'cancel-p1-helper.mjs')
      writeFileSync(helperPath, helperJs, 'utf8')
      const mod = (await import(pathToFileURL(helperPath).href)) as {
        resolveAgentCancelOutcome: (input: {
          ok: boolean
          httpStatus?: number
          status?: string
          networkError?: boolean
          timedOut?: boolean
          streamFinishedNaturally?: boolean
        }) => { phase: string; label: string; markStopped: boolean }
        requestAgentRunCancel: (params: {
          chatEndpoint: string
          runId: string | null
          sessionId: string
          headers: Record<string, string>
          fetchImpl?: typeof fetch
          wasNaturallyFinished?: () => boolean
          timeoutMs?: number
        }) => Promise<{ phase: string; label: string; markStopped: boolean }>
        createAgentCancelFlightGuard: () => {
          isInFlight: () => boolean
          tryEnter: () => number | null
          finish: (token: number) => boolean
          reset: () => void
        }
        shouldApplyAgentCancelOutcome: (params: {
          requestedRunId: string | null
          currentRunId: string | null
          requestedAssistantId: string | null
          currentAssistantId: string | null
        }) => boolean
      }

      // (a) Hanging cancel request aborts via AbortController timeout and exits Stopping...
      let sawAbort = false
      const timedOutOutcome = await mod.requestAgentRunCancel({
        chatEndpoint: '/api/agent/chat',
        runId: 'run_hang',
        sessionId: 'sess_1',
        headers: { 'Content-Type': 'application/json' },
        timeoutMs: 30,
        fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                sawAbort = true
                const err = new Error('aborted')
                err.name = 'AbortError'
                reject(err)
              },
              { once: true },
            )
          })) as typeof fetch,
      })
      expect(sawAbort).toBe(true)
      expect(timedOutOutcome.phase).toBe('stopped')
      expect(timedOutOutcome.markStopped).toBe(false)
      expect(timedOutOutcome.label).toContain('timed out')

      // (b) streamFinishedNaturally takes precedence over concurrent 202 and 500
      for (const input of [
        { ok: true, httpStatus: 202, status: 'cancelling', streamFinishedNaturally: true },
        { ok: true, httpStatus: 202, status: 'cancel_requested', streamFinishedNaturally: true },
        { ok: false, httpStatus: 500, streamFinishedNaturally: true },
      ]) {
        const res = mod.resolveAgentCancelOutcome(input)
        expect(res).toEqual({
          phase: 'idle',
          label: 'Run had already finished',
          markStopped: false,
        })
      }

      // (c) Stale cancel does not pollute a newly started run or assistant message
      expect(
        mod.shouldApplyAgentCancelOutcome({
          requestedRunId: 'run_1',
          currentRunId: 'run_1',
          requestedAssistantId: 'a-1',
          currentAssistantId: 'a-1',
        }),
      ).toBe(true)
      expect(
        mod.shouldApplyAgentCancelOutcome({
          requestedRunId: 'run_1',
          currentRunId: 'run_2',
          requestedAssistantId: 'a-1',
          currentAssistantId: 'a-1',
        }),
      ).toBe(false)
      expect(
        mod.shouldApplyAgentCancelOutcome({
          requestedRunId: 'run_1',
          currentRunId: null,
          requestedAssistantId: 'a-1',
          currentAssistantId: 'a-2',
        }),
      ).toBe(false)

      // (d) Re-entrancy guard blocks rapid double-click Stop and isolates stale settlement after reset
      const guard = mod.createAgentCancelFlightGuard()
      let releaseFirst!: () => void
      let fetchCalls = 0
      const invokeStop = async (runId: string) => {
        const token = guard.tryEnter()
        if (token === null) return 'skipped'
        try {
          await mod.requestAgentRunCancel({
            chatEndpoint: '/api/agent/chat',
            runId,
            sessionId: 'sess_1',
            headers: { 'Content-Type': 'application/json' },
            fetchImpl: (async () => {
              fetchCalls += 1
              await new Promise<void>((r) => {
                releaseFirst = r
              })
              return new Response(JSON.stringify({ ok: true, status: 'cancelled' }), { status: 200 })
            }) as typeof fetch,
          })
          return 'completed'
        } finally {
          guard.finish(token)
        }
      }
      const firstStop = invokeStop('run_1')
      const secondClick = await invokeStop('run_1')
      expect(secondClick).toBe('skipped')
      expect(guard.isInFlight()).toBe(true)
      expect(fetchCalls).toBe(1)

      // Reset (e.g. New Session) immediately allows a new Stop without stale settlement unlocking it
      guard.reset()
      expect(guard.isInFlight()).toBe(false)
      const newToken = guard.tryEnter()
      expect(newToken).not.toBeNull()
      releaseFirst()
      expect(await firstStop).toBe('completed')
      expect(guard.isInFlight()).toBe(true)
      expect(guard.finish(newToken!)).toBe(true)
      expect(guard.isInFlight()).toBe(false)
    } finally {
      rmSync(tmpHelperDir, { recursive: true, force: true })
    }
  })

  it('B05 P1: generated server/agent.ts uses HttpOnly aisaas_agent_sid cookie for anonymous cancel (anti-X-Visitor-Id spoof), bypasses heavy router/sandbox on /cancel, and forwards waitUntil', async () => {
    const modeBRoot = mkdtempSync(join(tmpdir(), 'aisaas-b05-p1-server-'))
    const modeBDir = join(modeBRoot, 'b05-p1-app')
    const packagesDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
    const moduleDir = join(modeBDir, '.b05-p1-runtime')
    const originalFetch = globalThis.fetch
    try {
      expect(
        (await runCli(['project', 'init', 'B05 P1 App', '--template', 'tool-first', '--dir', modeBDir, '--json']))
          .exitCode,
      ).toBe(EXIT_CODES.OK)
      expect(
        (await runCli(['project', 'add', 'agent', '--with-sandbox', '--dir', modeBDir, '--json']))
          .exitCode,
      ).toBe(EXIT_CODES.OK)
      const src = readFileSync(join(modeBDir, 'server', 'agent.ts'), 'utf8')
      const cancelRouteIdx = src.indexOf("app.post('/api/agent/runs/:runId/cancel'")
      const cancelRouteEnd = src.indexOf("app.all('/api/agent/*'", cancelRouteIdx)
      const cancelRouteSrc = src.slice(cancelRouteIdx, cancelRouteEnd)
      expect(cancelRouteSrc).not.toContain('createRequestAgentHandlers')
      expect(cancelRouteSrc).toContain('handleCancelRun')
      expect(src).toContain('waitUntil')

      const js = ts.transpileModule(src, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText
      const scopeDir = join(modeBDir, 'node_modules', '@aisaaskit')
      mkdirSync(scopeDir, { recursive: true })
      for (const pkg of ['core', 'kit', 'agent']) {
        symlinkSync(join(packagesDir, pkg), join(scopeDir, pkg), 'dir')
      }
      const zodCandidate = [
        join(packagesDir, 'kit', 'node_modules', 'zod'),
        join(packagesDir, '..', 'node_modules', 'zod'),
      ].find((p) => existsSync(p))
      if (zodCandidate) symlinkSync(zodCandidate, join(modeBDir, 'node_modules', 'zod'), 'dir')
      mkdirSync(moduleDir, { recursive: true })
      const modulePath = join(moduleDir, 'agent-p1.mjs')
      writeFileSync(modulePath, js, 'utf8')

      const fetchUrls: string[] = []
      let notifyLlm!: () => void
      const llmStarted = new Promise<void>((r) => {
        notifyLlm = r
      })
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        fetchUrls.push(url)
        if (url.startsWith('https://cp.should-not-be-called-on-cancel.test')) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.startsWith('https://sandbox.should-not-be-called-on-cancel.test')) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        notifyLlm()
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          }
          if (init?.signal?.aborted) onAbort()
          init?.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }) as typeof fetch

      const mod = (await import(pathToFileURL(modulePath).href)) as {
        resolveAgentActorKey: (env: unknown, req: Request, opts?: unknown) => Promise<string | undefined>
        registerAgentRoutes: (app: unknown, options?: unknown) => void
      }

      // 1. resolveAgentActorKey ignores unsigned X-Visitor-Id and returns undefined for guests
      const guestActor = await mod.resolveAgentActorKey(
        {},
        new Request('https://app.test/api/agent/chat', {
          headers: { 'x-visitor-id': 'v_spoofed_12345678' },
        }),
      )
      expect(guestActor).toBeUndefined()

      // 2. Anonymous chat mints aisaas_agent_sid cookie; spoofed X-Visitor-Id fails; cookie cancels cleanly without control-plane fetch; waitUntil is invoked
      type RouteHandler = (c: unknown) => Promise<Response>
      const routes = new Map<string, RouteHandler>()
      const app = {
        post: (path: string, h: RouteHandler) => routes.set(`POST ${path}`, h),
        get: (path: string, h: RouteHandler) => routes.set(`GET ${path}`, h),
        all: (path: string, h: RouteHandler) => routes.set(`ALL ${path}`, h),
      }
      mod.registerAgentRoutes(app)
      const waitUntilPromises: Promise<unknown>[] = []
      const executionCtx = { waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p) }
      const env = {
        AI_GATEWAY_URL: 'https://gw.test/v1',
        AI_API_KEY: 'sk-test-only',
        AISAAS_CONSOLE_URL: 'https://cp.should-not-be-called-on-cancel.test',
        AISAAS_CONSOLE_TOKEN: 'tok-test',
        SANDBOX_URL: 'https://sandbox.should-not-be-called-on-cancel.test',
      }

      const chatRes = await routes.get('POST /api/agent/chat')!({
        env,
        executionCtx,
        req: {
          raw: new Request('https://app.test/api/agent/chat', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-visitor-id': 'v_victim_12345678',
            },
            body: JSON.stringify({
              prompt: 'guest task',
              sessionId: 'sess_anon_b05',
              operationId: 'op_anon_b05',
              stream: true,
            }),
          }),
        },
      })
      expect(chatRes.status).toBe(200)
      const setCookie = chatRes.headers.get('set-cookie') ?? ''
      expect(setCookie).toMatch(/^aisaas_agent_sid=asid_[0-9a-f]{32};/)
      const anonCookie = setCookie.split(';')[0]!
      const streamPromise = chatRes.text()
      await llmStarted

      const fetchCountBeforeCancel = fetchUrls.length

      // Attacker spoofing X-Visitor-Id without the HttpOnly cookie CANNOT cancel
      const spoofRes = await routes.get('POST /api/agent/runs/:runId/cancel')!({
        env,
        executionCtx,
        req: {
          raw: new Request('https://app.test/api/agent/runs/op_anon_b05/cancel', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-visitor-id': 'v_victim_12345678',
            },
            body: JSON.stringify({ sessionId: 'sess_anon_b05' }),
          }),
        },
      })
      expect([403, 404]).toContain(spoofRes.status)

      // Legitimate anonymous user presenting their HttpOnly cookie CAN cancel
      const cancelRes = await routes.get('POST /api/agent/runs/:runId/cancel')!({
        env,
        executionCtx,
        req: {
          raw: new Request('https://app.test/api/agent/runs/op_anon_b05/cancel', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: anonCookie,
            },
            body: JSON.stringify({ sessionId: 'sess_anon_b05' }),
          }),
        },
      })
      expect(cancelRes.status).toBe(200)
      expect(await cancelRes.json()).toEqual({
        ok: true,
        runId: 'op_anon_b05',
        cancelled: true,
        status: 'cancelled',
        confirmed: true,
      })

      // Zero dynamicRouter.resolveRoute / capabilities / sandbox fetch calls occurred during /cancel!
      const cancelPhaseUrls = fetchUrls.slice(fetchCountBeforeCancel)
      expect(
        cancelPhaseUrls.filter(
          (u) =>
            u.startsWith('https://sandbox.should-not-be-called-on-cancel.test') ||
            (u.startsWith('https://cp.should-not-be-called-on-cancel.test') && !u.includes('usage-costs')),
        ),
      ).toEqual([])

      await streamPromise
      await Promise.allSettled(waitUntilPromises)
      expect(waitUntilPromises.length).toBeGreaterThan(0)
    } finally {
      globalThis.fetch = originalFetch
      rmSync(moduleDir, { recursive: true, force: true })
      rmSync(modeBRoot, { recursive: true, force: true })
    }
  }, 90_000)
})
