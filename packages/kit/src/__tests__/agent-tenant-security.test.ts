import { describe, expect, it } from 'vitest'
import {
  AGENT_SID_COOKIE_NAME,
  createAgent,
  createAgentHandlers,
  createMemoryAgentSessionStore,
  defineAgentTool,
} from '../agent.js'
import { AiRouter, type ChatGatewayTurnOutput } from '../ai.js'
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
})
