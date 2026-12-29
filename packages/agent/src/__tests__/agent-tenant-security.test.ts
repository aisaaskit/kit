import { describe, expect, it } from 'vitest'
import {
  AGENT_SID_COOKIE_NAME,
  createAgent,
  createAgentHandlers,
  createMemoryAgentSessionStore,
  createSqlAgentSessionStore,
  defineAgentTool,
} from '../agent.js'
import { createNodeSqliteAdapter, type NodeSqliteDatabaseLike } from '@aisaaskit/kit/adapters'
import { AiRouter, type ChatGatewayTurnOutput } from '@aisaaskit/kit/ai'
import { createMemoryWorkspaceFS, type AgentWorkspaceFS } from '../workspace-fs.js'

function createScriptedRouter(outputs: ChatGatewayTurnOutput[]): AiRouter {
  let idx = 0
  return new AiRouter({
    projectId: 'proj_tenant_sec',
    env: 'production',
    routes: {
      default: { primary: { provider: 'openai', model: 'gpt-4o-mini' }, fallbacks: [] },
    },
    onUsageCost: () => {},
    chatTransport: {
      async invokeTurn() {
        const next = outputs[Math.min(idx, outputs.length - 1)]!
        idx += 1
        return next
      },
      async *streamTurn() {
        const output = outputs[Math.min(idx, outputs.length - 1)]!
        idx += 1
        if (output.content) yield { type: 'text_delta', text: output.content }
        yield { type: 'complete', output }
      },
    },
  })
}

function makeTurn(content: string): ChatGatewayTurnOutput {
  return { content, toolCalls: [], tokensIn: 10, tokensOut: 5, costUsd: 0.0001 }
}

function extractCookiePair(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? ''
  return raw.split(';')[0]?.trim() ?? ''
}

describe('Agent HTTP tenant isolation via server-issued HttpOnly cookie', () => {
  it('mints an HttpOnly aisaas_agent_sid cookie on anonymous requests (Secure on https, omitted on http)', async () => {
    const agent = createAgent({
      router: createScriptedRouter([makeTurn('hello')]),
      model: 'default',
      sessionStore: createMemoryAgentSessionStore(),
    })
    const handlers = createAgentHandlers(agent, { basePath: '/api/agent' })

    const httpsRes = await handlers.handleRequest(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hi', sessionId: 'sess_https' }),
      }),
    )
    expect(httpsRes.status).toBe(200)
    const httpsSetCookie = httpsRes.headers.get('set-cookie') ?? ''
    expect(httpsSetCookie).toMatch(new RegExp(`^${AGENT_SID_COOKIE_NAME}=asid_[0-9a-f]{32};`))
    expect(httpsSetCookie).toContain('Path=/')
    expect(httpsSetCookie).toContain('HttpOnly')
    expect(httpsSetCookie).toContain('SameSite=Lax')
    expect(httpsSetCookie).toContain('Max-Age=2592000')
    expect(httpsSetCookie).toContain('Secure')

    const httpRes = await handlers.handleRequest(
      new Request('http://127.0.0.1:8787/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hi local', sessionId: 'sess_http' }),
      }),
    )
    expect(httpRes.status).toBe(200)
    const httpSetCookie = httpRes.headers.get('set-cookie') ?? ''
    expect(httpSetCookie).toMatch(new RegExp(`^${AGENT_SID_COOKIE_NAME}=asid_[0-9a-f]{32};`))
    expect(httpSetCookie).toContain('HttpOnly')
    expect(httpSetCookie).not.toContain('Secure')
  })

  it('blocks cross-user session reads, approvals, and WorkspaceFS downloads even when spoofing X-Visitor-Id or actorKey', async () => {
    const workspaces = new Map<string, AgentWorkspaceFS>()
    const wsFor = (actorKey: string): AgentWorkspaceFS => {
      let ws = workspaces.get(actorKey)
      if (!ws) {
        ws = createMemoryWorkspaceFS()
        workspaces.set(actorKey, ws)
      }
      return ws
    }

    const deployTool = defineAgentTool({
      name: 'deploy_prod',
      description: 'Deploy to prod',
      parameters: { type: 'object', properties: {} },
      requireApproval: true,
      async execute() {
        return { ok: true }
      },
    })

    const agent = createAgent({
      router: createScriptedRouter([
        {
          content: 'Need approval',
          toolCalls: [{ id: 'tc_1', name: 'deploy_prod', arguments: {} }],
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.0001,
        },
        makeTurn('done'),
      ]),
      model: 'default',
      tools: [deployTool],
      sessionStore: createMemoryAgentSessionStore(),
    })

    const handlers = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveWorkspaceFs: (actor) => wsFor(actor.actorKey),
    })

    // 1. Victim (anonymous) sends X-Visitor-Id and creates a session + uploads a secret file
    const victimVisitorId = 'v_victim_1234567890'
    const victimChat = await handlers.handleRequest(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-visitor-id': victimVisitorId,
        },
        body: JSON.stringify({
          sessionId: 'sess_victim_secret',
          actorKey: 'spoofed_victim_actor',
          prompt: 'deploy now',
        }),
      }),
    )
    expect(victimChat.status).toBe(200)
    const victimCookie = extractCookiePair(victimChat)
    expect(victimCookie).toMatch(/^aisaas_agent_sid=asid_[0-9a-f]{32}$/)

    // Session actorKey must be cookie:<sid>, NOT X-Visitor-Id or body.actorKey
    const storedSession = await agent.sessionStore.get('sess_victim_secret')
    expect(storedSession?.actorKey).toBe(`cookie:${victimCookie.split('=')[1]}`)

    // Victim uploads a confidential file using their server-issued cookie
    const victimUpload = await handlers.handleRequest(
      new Request('https://app.example/api/agent/files', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: victimCookie,
          'x-visitor-id': victimVisitorId,
        },
        body: JSON.stringify({
          filename: 'payroll.csv',
          content: 'alice,100000\nbob,95000\n',
        }),
      }),
    )
    expect(victimUpload.status).toBe(201)
    // Valid cookie presented -> no duplicate Set-Cookie issued
    expect(victimUpload.headers.get('set-cookie')).toBeNull()

    // 2. Attacker spoofs victim's X-Visitor-Id, body.actorKey, and ?actorKey=
    const attackerSessionRead = await handlers.handleRequest(
      new Request(
        `https://app.example/api/agent/sessions/sess_victim_secret?actorKey=${encodeURIComponent(storedSession!.actorKey)}`,
        {
          method: 'GET',
          headers: { 'x-visitor-id': victimVisitorId },
        },
      ),
    )
    expect(attackerSessionRead.status).toBe(403)
    expect(extractCookiePair(attackerSessionRead)).toMatch(/^aisaas_agent_sid=asid_[0-9a-f]{32}$/)
    expect(extractCookiePair(attackerSessionRead)).not.toBe(victimCookie)

    // Attacker tries forging an invalid aisaas_agent_sid cookie -> rejected & replaced
    const forgedRead = await handlers.handleRequest(
      new Request('https://app.example/api/agent/sessions/sess_victim_secret', {
        method: 'GET',
        headers: {
          cookie: `${AGENT_SID_COOKIE_NAME}=invalid_forged_value`,
          'x-visitor-id': victimVisitorId,
        },
      }),
    )
    expect(forgedRead.status).toBe(403)
    expect(extractCookiePair(forgedRead)).toMatch(/^aisaas_agent_sid=asid_[0-9a-f]{32}$/)

    // Attacker tries approving victim's paused tool call by spoofing X-Visitor-Id & body.actorKey
    const attackerApprove = await handlers.handleRequest(
      new Request('https://app.example/api/agent/approve', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-visitor-id': victimVisitorId,
        },
        body: JSON.stringify({
          sessionId: 'sess_victim_secret',
          actorKey: storedSession!.actorKey,
          decisions: { tc_1: { approved: true } },
        }),
      }),
    )
    expect(attackerApprove.status).toBe(403)

    // Attacker tries downloading victim's file by spoofing X-Visitor-Id & ?actorKey=
    const attackerDownload = await handlers.handleRequest(
      new Request(
        `https://app.example/api/agent/files/download?path=uploads/payroll.csv&actorKey=${encodeURIComponent(storedSession!.actorKey)}`,
        {
          method: 'GET',
          headers: { 'x-visitor-id': victimVisitorId },
        },
      ),
    )
    expect(attackerDownload.status).toBe(404)

    // Attacker listing sessions sees empty list
    const attackerList = await handlers.handleRequest(
      new Request(
        `https://app.example/api/agent/sessions?actorKey=${encodeURIComponent(storedSession!.actorKey)}`,
        {
          method: 'GET',
          headers: { 'x-visitor-id': victimVisitorId },
        },
      ),
    )
    expect(attackerList.status).toBe(200)
    expect(((await attackerList.json()) as { sessions: unknown[] }).sessions).toEqual([])

    // 3. Victim sending their own HttpOnly cookie CAN read session, list sessions, download file, and approve
    const victimGet = await handlers.handleRequest(
      new Request('https://app.example/api/agent/sessions/sess_victim_secret', {
        method: 'GET',
        headers: { cookie: victimCookie },
      }),
    )
    expect(victimGet.status).toBe(200)
    expect(victimGet.headers.get('set-cookie')).toBeNull()

    const victimDownload = await handlers.handleRequest(
      new Request('https://app.example/api/agent/files/download?path=uploads/payroll.csv', {
        method: 'GET',
        headers: { cookie: victimCookie },
      }),
    )
    expect(victimDownload.status).toBe(200)
    expect(await victimDownload.text()).toBe('alice,100000\nbob,95000\n')

    const victimApprove = await handlers.handleRequest(
      new Request('https://app.example/api/agent/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: victimCookie },
        body: JSON.stringify({
          sessionId: 'sess_victim_secret',
          decisions: { tc_1: { approved: true } },
        }),
      }),
    )
    expect(victimApprove.status).toBe(200)
  })

  it('uses custom resolveActorKey when authenticated, and falls back to isolated HttpOnly cookies when it returns null', async () => {
    const agent = createAgent({
      router: createScriptedRouter([makeTurn('ok 1'), makeTurn('ok 2'), makeTurn('ok 3')]),
      model: 'default',
      sessionStore: createMemoryAgentSessionStore(),
    })
    const handlers = createAgentHandlers(agent, {
      basePath: '/api/agent',
      resolveActorKey: (req) => req.headers.get('x-auth-user'),
    })

    // Authenticated request -> uses x-auth-user, does NOT set anonymous cookie
    const authRes = await handlers.handleRequest(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-auth-user': 'acct_alice' },
        body: JSON.stringify({ sessionId: 'sess_auth', prompt: 'hi' }),
      }),
    )
    expect(authRes.status).toBe(200)
    expect(authRes.headers.get('set-cookie')).toBeNull()
    expect((await agent.sessionStore.get('sess_auth'))?.actorKey).toBe('acct_alice')

    // Unauthenticated guest 1 -> isolated cookie, NOT shared 'anonymous'
    const guest1 = await handlers.handleRequest(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess_guest1', prompt: 'hi guest 1' }),
      }),
    )
    expect(guest1.status).toBe(200)
    const guest1Cookie = extractCookiePair(guest1)
    expect(guest1Cookie).toMatch(/^aisaas_agent_sid=asid_[0-9a-f]{32}$/)

    // Unauthenticated guest 2 (no cookie) cannot read guest 1's session
    const guest2Read = await handlers.handleRequest(
      new Request('https://app.example/api/agent/sessions/sess_guest1', {
        method: 'GET',
      }),
    )
    expect(guest2Read.status).toBe(403)
  })

  it('isolates run cancellation across tenants, users, and sessions (other users cannot cancel or inspect, and colliding runIds stay isolated)', async () => {
    const startedByActor = new Map<string, () => void>()
    const abortedByActor = new Map<string, boolean>()
    const releaseByActor = new Map<string, () => void>()
    const waitStarted = (label: string) =>
      new Promise<void>((resolve) => {
        startedByActor.set(label, resolve)
      })

    const makeActorTool = (label: string) =>
      defineAgentTool({
        name: 'hold_step',
        description: 'Waits until aborted or released',
        parameters: { type: 'object', properties: {} },
        async execute(_args, ctx) {
          abortedByActor.set(label, false)
          startedByActor.get(label)?.()
          return await new Promise((resolve) => {
            releaseByActor.set(label, () => resolve({ ok: true }))
            ctx.signal?.addEventListener(
              'abort',
              () => {
                abortedByActor.set(label, true)
                resolve({ cancelled: true })
              },
              { once: true },
            )
          })
        },
      })

    const makeBlockingRouter = () =>
      createScriptedRouter([
        {
          content: 'starting',
          toolCalls: [{ id: 'tc_hold', name: 'hold_step', arguments: {} }],
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.0001,
        },
        makeTurn('finished after hold'),
      ])

    const sharedStore = createMemoryAgentSessionStore()
    const handlers = createAgentHandlers(
      createAgent({
        router: createScriptedRouter([makeTurn('unused placeholder')]),
        model: 'default',
        sessionStore: sharedStore,
      }),
      {
        basePath: '/api/agent',
        resolveActorKey: (req) => {
          const tenant = req.headers.get('x-tenant-id')
          const user = req.headers.get('x-auth-user')
          return tenant && user ? `tenant:${tenant}:user:${user}` : null
        },
      },
    )

    // 1. Tenant A Alice and Tenant B Alice concurrently run with the SAME operationId (`op_shared_id`)
    const startedA = waitStarted('acme:alice')
    const startedB = waitStarted('globex:alice')

    const runARes = await handlers.handleRequest(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tenant-id': 'acme',
          'x-auth-user': 'alice',
        },
        body: JSON.stringify({
          prompt: 'acme task',
          sessionId: 'sess_acme_1',
          operationId: 'op_shared_id',
          stream: true,
        }),
      }),
      { router: makeBlockingRouter(), tools: [makeActorTool('acme:alice')], sessionStore: sharedStore },
    )
    const runBRes = await handlers.handleRequest(
      new Request('https://app.example/api/agent/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tenant-id': 'globex',
          'x-auth-user': 'alice',
        },
        body: JSON.stringify({
          prompt: 'globex task',
          sessionId: 'sess_globex_1',
          operationId: 'op_shared_id',
          stream: true,
        }),
      }),
      { router: makeBlockingRouter(), tools: [makeActorTool('globex:alice')], sessionStore: sharedStore },
    )
    const streamA = runARes.text()
    const streamB = runBRes.text()
    await Promise.all([startedA, startedB])

    // 2. Different user in Tenant A (bob) cannot cancel or inspect either run
    const bobCancel = await handlers.handleRequest(
      new Request('https://app.example/api/agent/runs/op_shared_id/cancel', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tenant-id': 'acme',
          'x-auth-user': 'bob',
        },
        body: JSON.stringify({ sessionId: 'sess_acme_1' }),
      }),
      { sessionStore: sharedStore },
    )
    expect(bobCancel.status).toBe(403)
    const bobBody = (await bobCancel.json()) as Record<string, unknown>
    expect(bobBody.status).toBeUndefined()
    expect(bobBody.confirmed).toBeUndefined()
    expect(JSON.stringify(bobBody)).not.toContain('sess_acme_1')
    expect(JSON.stringify(bobBody)).not.toContain('sess_globex_1')
    expect(abortedByActor.get('acme:alice')).toBe(false)
    expect(abortedByActor.get('globex:alice')).toBe(false)

    // 3. Anonymous spoofed request cannot cancel authenticated run
    const anonSpoof = await handlers.handleRequest(
      new Request('https://app.example/api/agent/runs/op_shared_id/cancel', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-visitor-id': 'v_victim_1234567890',
        },
        body: JSON.stringify({
          sessionId: 'sess_acme_1',
          actorKey: 'tenant:acme:user:alice',
        }),
      }),
      { sessionStore: sharedStore },
    )
    expect(anonSpoof.status).toBe(403)
    expect(abortedByActor.get('acme:alice')).toBe(false)
    expect(abortedByActor.get('globex:alice')).toBe(false)

    // 4. Tenant A Alice cancels `op_shared_id` -> ONLY Tenant A's run aborts; Tenant B's run continues untouched
    const acmeCancel = await handlers.handleRequest(
      new Request('https://app.example/api/agent/runs/op_shared_id/cancel', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tenant-id': 'acme',
          'x-auth-user': 'alice',
        },
        body: JSON.stringify({ sessionId: 'sess_acme_1' }),
      }),
      { sessionStore: sharedStore },
    )
    expect(acmeCancel.status).toBe(200)
    expect(await acmeCancel.json()).toEqual({
      ok: true,
      runId: 'op_shared_id',
      cancelled: true,
      status: 'cancelled',
      confirmed: true,
    })
    expect(abortedByActor.get('acme:alice')).toBe(true)
    expect(abortedByActor.get('globex:alice')).toBe(false)
    await streamA

    // 5. Release Tenant B Alice's run and verify it completes naturally
    releaseByActor.get('globex:alice')?.()
    const sseB = await streamB
    expect(sseB).toContain('finished after hold')
    const globexAfter = await handlers.handleRequest(
      new Request('https://app.example/api/agent/runs/op_shared_id/cancel', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tenant-id': 'globex',
          'x-auth-user': 'alice',
        },
        body: JSON.stringify({ sessionId: 'sess_globex_1' }),
      }),
      { sessionStore: sharedStore },
    )
    expect(globexAfter.status).toBe(200)
    expect(await globexAfter.json()).toEqual({
      ok: true,
      runId: 'op_shared_id',
      cancelled: false,
      status: 'already_finished',
    })
  })

  it('P0-3: real SQLite createSqlAgentSessionStore isolates cross-isolate cancellation across tenants sharing the same operationId', async () => {
    const { DatabaseSync } = (await import('node:sqlite')) as {
      DatabaseSync: new (path: string) => NodeSqliteDatabaseLike
    }
    const rawDb = new DatabaseSync(':memory:')
    try {
      const adapterA = createNodeSqliteAdapter(rawDb)
      const adapterB = createNodeSqliteAdapter(rawDb)
      const storeA = createSqlAgentSessionStore(adapterA)
      const storeB = createSqlAgentSessionStore(adapterB)

      const startedByActor = new Map<string, () => void>()
      const releaseByActor = new Map<string, () => void>()
      const waitStarted = (label: string) =>
        new Promise<void>((resolve) => {
          startedByActor.set(label, resolve)
        })

      const makeHoldTool = (label: string) =>
        defineAgentTool({
          name: 'hold_step',
          description: 'Waits until released',
          parameters: { type: 'object', properties: {} },
          async execute() {
            startedByActor.get(label)?.()
            return await new Promise((resolve) => {
              releaseByActor.set(label, () => resolve({ ok: true }))
            })
          },
        })

      const makeMultiStepRouter = (finalText: string) =>
        createScriptedRouter([
          {
            content: 'step 1',
            toolCalls: [{ id: 'tc_1', name: 'hold_step', arguments: {} }],
            tokensIn: 10,
            tokensOut: 5,
            costUsd: 0.0001,
          },
          makeTurn(finalText),
        ])

      const resolveActorKey = (req: Request) => {
        const tenant = req.headers.get('x-tenant-id')
        const user = req.headers.get('x-auth-user')
        return tenant && user ? `tenant:${tenant}:user:${user}` : null
      }

      // Two distinct handler instances sharing the same SQLite DB simulate 2 Worker isolates
      const isolateA = createAgentHandlers(
        createAgent({
          router: createScriptedRouter([makeTurn('unused')]),
          model: 'default',
          sessionStore: storeA,
        }),
        { basePath: '/api/agent', resolveActorKey },
      )
      const isolateB = createAgentHandlers(
        createAgent({
          router: createScriptedRouter([makeTurn('unused')]),
          model: 'default',
          sessionStore: storeB,
        }),
        { basePath: '/api/agent', resolveActorKey },
      )
      const storeC = createSqlAgentSessionStore(createNodeSqliteAdapter(rawDb))
      const isolateC = createAgentHandlers(
        createAgent({
          router: createScriptedRouter([makeTurn('unused')]),
          model: 'default',
          sessionStore: storeC,
        }),
        { basePath: '/api/agent', resolveActorKey },
      )

      // Pre-create Tenant B's legitimate session in SQL store
      await storeB.save({
        id: 'sess_b_legit',
        actorKey: 'tenant:globex:user:bob',
        status: 'active',
        messages: [],
        pendingApprovals: [],
        compaction: null,
        artifacts: {},
        totalSteps: 0,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalCostUsd: 0,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      })

      // 1. Tenant A starts `op_1` on Isolate A; Tenant B starts `op_1` on Isolate B
      const startedA = waitStarted('tenantA')
      const startedB = waitStarted('tenantB')

      const runARes = await isolateA.handleRequest(
        new Request('https://app.example/api/agent/chat', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-tenant-id': 'acme',
            'x-auth-user': 'alice',
          },
          body: JSON.stringify({
            prompt: 'acme critical task',
            sessionId: 'sess_a_1',
            operationId: 'op_1',
            stream: true,
          }),
        }),
        {
          router: makeMultiStepRouter('ACME_COMPLETED_SAFELY'),
          tools: [makeHoldTool('tenantA')],
          sessionStore: storeA,
        },
      )
      const runBRes = await isolateB.handleRequest(
        new Request('https://app.example/api/agent/chat', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-tenant-id': 'globex',
            'x-auth-user': 'bob',
          },
          body: JSON.stringify({
            prompt: 'globex task',
            sessionId: 'sess_b_legit',
            operationId: 'op_1',
            stream: true,
          }),
        }),
        {
          router: makeMultiStepRouter('GLOBEX_SHOULD_BE_CANCELLED'),
          tools: [makeHoldTool('tenantB')],
          sessionStore: storeB,
        },
      )
      const streamAPromise = runARes.text()
      const streamBPromise = runBRes.text()
      await Promise.all([startedA, startedB])

      // 2a. Tenant B sends cross-isolate /cancel for `op_1` to Isolate C (zero in-memory runs) using Tenant B's OWN legitimate session
      const bCancelOnC = await isolateC.handleRequest(
        new Request('https://app.example/api/agent/runs/op_1/cancel', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-tenant-id': 'globex',
            'x-auth-user': 'bob',
          },
          body: JSON.stringify({ sessionId: 'sess_b_legit' }),
        }),
        { sessionStore: storeC },
      )
      expect(bCancelOnC.status).toBe(202)
      expect(await bCancelOnC.json()).toMatchObject({
        ok: true,
        runId: 'op_1',
        status: 'cancel_requested',
        crossIsolate: true,
      })

      // 2b. Tenant B sends cross-isolate /cancel for `op_1` using Tenant B's OWN legitimate session to Isolate A (where Tenant A has in-memory `op_1`)
      const bCancelCross = await isolateA.handleRequest(
        new Request('https://app.example/api/agent/runs/op_1/cancel', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-tenant-id': 'globex',
            'x-auth-user': 'bob',
          },
          body: JSON.stringify({ sessionId: 'sess_b_legit' }),
        }),
        { sessionStore: storeA },
      )
      expect(bCancelCross.status).toBe(202)
      expect(await bCancelCross.json()).toMatchObject({
        ok: true,
        runId: 'op_1',
        status: 'cancel_requested',
        crossIsolate: true,
      })

      // Direct SQL store checks: only (globex:bob, sess_b_legit, op_1) is marked cancelled — NEVER Tenant A!
      expect(
        await storeA.isRunCancelled!('op_1', 'sess_a_1', 'tenant:acme:user:alice'),
      ).toBe(false)
      expect(await storeA.isRunCancelled!('op_1', 'sess_a_1')).toBe(false)
      expect(
        await storeB.isRunCancelled!('op_1', 'sess_b_legit', 'tenant:globex:user:bob'),
      ).toBe(true)

      // 3. Release both tools: Tenant A MUST finish normally; Tenant B MUST stop cancelled!
      releaseByActor.get('tenantA')?.()
      releaseByActor.get('tenantB')?.()
      const [sseA, sseB] = await Promise.all([streamAPromise, streamBPromise])

      expect(sseA).toContain('ACME_COMPLETED_SAFELY')
      expect(sseA).not.toMatch(/"cancelled":true/)

      expect(sseB).not.toContain('GLOBEX_SHOULD_BE_CANCELLED')
      expect(sseB).toMatch(/"cancelled":true/)

      // 4. Both tenants can independently mark the same `op_1` cancelled without overwriting each other
      await storeA.markRunCancelled!('op_1', 'tenant:acme:user:alice', 'sess_a_1')
      expect(
        await storeA.isRunCancelled!('op_1', 'sess_a_1', 'tenant:acme:user:alice'),
      ).toBe(true)
      expect(
        await storeB.isRunCancelled!('op_1', 'sess_b_legit', 'tenant:globex:user:bob'),
      ).toBe(true)
      // Cross-session within same tenant stays isolated
      expect(
        await storeA.isRunCancelled!('op_1', 'sess_a_other', 'tenant:acme:user:alice'),
      ).toBe(false)
    } finally {
      rawDb.close()
    }
  })

  it('P0-3: migrates legacy SQLite aisaas_agent_cancelled_runs table and isolates memory store when sessionId is omitted', async () => {
    // 1. Memory store composite key: tenant A omitting sessionId cannot cancel/block tenant B's op_1
    const memStore = createMemoryAgentSessionStore()
    await memStore.markRunCancelled!('op_1', 'tenant:acme:user:alice')
    expect(await memStore.isRunCancelled!('op_1', 'sess_b_1', 'tenant:globex:user:bob')).toBe(false)
    expect(await memStore.isRunCancelled!('op_1', 'sess_b_1')).toBe(false)
    expect(await memStore.isRunCancelled!('op_1', undefined, 'tenant:globex:user:bob')).toBe(false)
    expect(await memStore.isRunCancelled!('op_1', undefined, 'tenant:acme:user:alice')).toBe(true)

    await memStore.markRunCancelled!('op_1', 'tenant:globex:user:bob', 'sess_b_1')
    expect(await memStore.isRunCancelled!('op_1', 'sess_b_1', 'tenant:globex:user:bob')).toBe(true)
    expect(await memStore.isRunCancelled!('op_1', 'sess_a_1', 'tenant:acme:user:alice')).toBe(false)

    // 2. Legacy SQLite schema (run_id TEXT PRIMARY KEY) auto-migrates to composite PK (actor_key, session_id, run_id)
    const { DatabaseSync } = (await import('node:sqlite')) as {
      DatabaseSync: new (path: string) => NodeSqliteDatabaseLike
    }
    const rawDb = new DatabaseSync(':memory:')
    try {
      rawDb.prepare(
        `CREATE TABLE aisaas_agent_cancelled_runs (
          run_id TEXT PRIMARY KEY,
          session_id TEXT,
          actor_key TEXT NOT NULL,
          cancelled_at_ms BIGINT NOT NULL
        )`,
      ).run()
      rawDb.prepare(
        `INSERT INTO aisaas_agent_cancelled_runs (run_id, session_id, actor_key, cancelled_at_ms)
         VALUES (?, ?, ?, ?)`,
      ).run('op_legacy', 'sess_a', 'tenant:a', 1700000000000)

      const sqlStore = createSqlAgentSessionStore(createNodeSqliteAdapter(rawDb))
      await sqlStore.init()
      await sqlStore.markRunCancelled!('op_legacy', 'tenant:b', 'sess_b')

      expect(await sqlStore.isRunCancelled!('op_legacy', 'sess_a', 'tenant:a')).toBe(true)
      expect(await sqlStore.isRunCancelled!('op_legacy', 'sess_b', 'tenant:b')).toBe(true)
      expect(await sqlStore.isRunCancelled!('op_legacy', 'sess_b', 'tenant:a')).toBe(false)
    } finally {
      rawDb.close()
    }
  })
})
