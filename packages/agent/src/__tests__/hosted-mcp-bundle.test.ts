import { describe, expect, it } from 'vitest'
import {
  createHostedMcpBundle,
  extractBearerApiKey,
  wrapMcpToolWithGuard,
  type McpToolDefinition,
  type McpVerificationEnv,
} from '../mcp-server.js'
import type { HonoContextLike } from '@aisaaskit/kit/http'

const TEST_ED25519_PUB_KEY_B64 = Buffer.alloc(32, 9).toString('base64')

describe('@aisaaskit/agent/mcp-server createHostedMcpBundle', () => {
  it('serves server-card.json, glama.json (maintainers & claimToken), and mcp-registry-auth (200/404)', async () => {
    const bundle = createHostedMcpBundle({
      name: 'com.acme/analyzer',
      version: '1.2.3',
      title: 'Acme Analyzer MCP',
      description: 'Deterministic data checks over Streamable HTTP MCP.',
      websiteUrl: 'https://acme.example.com',
      docsUrl: 'https://acme.example.com/docs',
      freeApiKeyUrl: 'https://acme.example.com/account',
      upgradeUrl: 'https://acme.example.com/pricing',
      glama: {
        maintainers: ['ops@acme.example.com', 'eng@acme.example.com'],
      },
      tools: [
        {
          name: 'ping_check',
          description: 'Health check tool',
          inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
          access: 'public',
          execute: async (args) => ({ ok: true, target: args.target ?? 'self' }),
        },
        {
          name: 'deep_scan',
          description: 'Metered Pro scan',
          inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
          access: 'authenticated',
          creditsCost: 5,
          execute: async () => ({ scanned: true }),
        },
      ],
    })

    // 1. /.well-known/mcp/server-card.json
    const cardRes = await bundle.handleRequest(
      new Request('https://acme.example.com/.well-known/mcp/server-card.json'),
      {},
    )
    expect(cardRes?.status).toBe(200)
    expect(cardRes?.headers.get('access-control-allow-origin')).toBe('*')
    const card = (await cardRes!.json()) as {
      name: string
      version: string
      transport: { type: string; endpoint: string }
      authentication: { type: string; optional: boolean; headers: string[] }
      tools: Array<{ name: string; access?: string; creditsCost?: number }>
    }
    expect(card.name).toBe('com.acme/analyzer')
    expect(card.transport).toEqual({
      type: 'streamable-http',
      endpoint: 'https://acme.example.com/api/mcp',
    })
    expect(card.authentication.type).toBe('bearer')
    expect(card.authentication.optional).toBe(true)
    expect(card.tools.map((t) => t.name)).toEqual(['ping_check', 'deep_scan'])
    expect(card.tools[1]?.creditsCost).toBe(5)

    // 2. /.well-known/glama.json -> maintainers schema by default
    const glamaRes = await bundle.handleRequest(
      new Request('https://acme.example.com/.well-known/glama.json'),
      {},
    )
    expect(glamaRes?.status).toBe(200)
    const glamaBody = (await glamaRes!.json()) as Record<string, unknown>
    expect(glamaBody).toEqual({
      $schema: 'https://glama.ai/mcp/schemas/connector.json',
      maintainers: ['ops@acme.example.com', 'eng@acme.example.com'],
    })

    // Also served at <mcpPath>/.well-known/glama.json and respects GLAMA_CLAIM_TOKEN override
    const claimRes = await bundle.handleRequest(
      new Request('https://acme.example.com/api/mcp/.well-known/glama.json'),
      { GLAMA_CLAIM_TOKEN: 'glama_claim_test_token' },
    )
    expect(claimRes?.status).toBe(200)
    expect(await claimRes!.json()).toEqual({
      claim: 'glama_claim_test_token',
      $schema: 'https://glama.ai/mcp/schemas/connector.json',
    })

    // 3. /.well-known/mcp-registry-auth -> 404 when absent, 200 when configured
    const regMissing = await bundle.handleRequest(
      new Request('https://acme.example.com/.well-known/mcp-registry-auth'),
      {},
    )
    expect(regMissing?.status).toBe(404)
    expect(bundle.registryAuthText({})).toBeNull()

    const regOk = await bundle.handleRequest(
      new Request('https://acme.example.com/.well-known/mcp-registry-auth'),
      { MCP_REGISTRY_PUBLIC_KEY: TEST_ED25519_PUB_KEY_B64 },
    )
    expect(regOk?.status).toBe(200)
    expect(await regOk!.text()).toBe(`v=MCPv1; k=ed25519; p=${TEST_ED25519_PUB_KEY_B64}`)
    expect(bundle.registryAuthText({ MCP_REGISTRY_PUBLIC_KEY: TEST_ED25519_PUB_KEY_B64 })).toBe(
      `v=MCPv1; k=ed25519; p=${TEST_ED25519_PUB_KEY_B64}`,
    )

    // 4. Unmatched path returns null
    const unmatched = await bundle.handleRequest(
      new Request('https://acme.example.com/unrelated'),
      {},
    )
    expect(unmatched).toBeNull()
  })

  it('extracts Bearer API keys and enforces apiKeyAuth + toolGuard auth/scope/credits checks', async () => {
    // Direct Bearer extractor checks
    const bearerReq = new Request('https://acme.example.com/api/mcp', {
      headers: { Authorization: 'Bearer acme_live_1234567890' },
    })
    expect(extractBearerApiKey(bearerReq, { allowXApiKey: false })).toEqual({
      scheme: 'bearer',
      token: 'acme_live_1234567890',
      keyPrefix: 'acme_liv',
    })
    const xApiKeyReq = new Request('https://acme.example.com/api/mcp', {
      headers: { 'X-API-Key': 'acme_live_xyz' },
    })
    expect(extractBearerApiKey(xApiKeyReq, { allowXApiKey: false })).toBeNull()
    expect(extractBearerApiKey(xApiKeyReq, { allowXApiKey: true })?.scheme).toBe('x-api-key')

    let remainingCredits = 1
    let executionCount = 0

    const bundle = createHostedMcpBundle({
      name: 'com.acme/guarded',
      version: '1.0.0',
      upgradeUrl: 'https://acme.example.com/pricing',
      freeApiKeyUrl: 'https://acme.example.com/keys',
      apiKeyAuth: {
        verifyKey: async (cred) => {
          if (cred.token === 'acme_valid_key_12345') {
            return {
              status: 'authenticated',
              userId: 'usr_1',
              plan: 'pro',
              isPro: true,
              scopes: ['tools:run'],
            }
          }
          if (cred.token === 'acme_limited_key_123') {
            return {
              status: 'authenticated',
              userId: 'usr_2',
              plan: 'free',
              isPro: false,
              scopes: ['tools:read'],
            }
          }
          return { status: 'invalid', reason: 'Unknown key' }
        },
      },
      toolGuard: {
        requireAuth: true,
        requiredScopes: ['tools:run'],
        upgradeUrl: 'https://acme.example.com/pricing',
        chargeCredits: async () => {
          if (remainingCredits <= 0) {
            return {
              allowed: false,
              errorCode: 'PAYMENT_REQUIRED',
              message: 'Out of credits',
              remaining: 0,
            }
          }
          remainingCredits -= 1
          return { allowed: true }
        },
      },
      tools: [
        {
          name: 'run_job',
          description: 'Runs a guarded job',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => {
            executionCount += 1
            return { ran: true, count: executionCount }
          },
        },
      ],
    })

    const callTool = (headers: Record<string, string> = {}) =>
      bundle.handleRequest(
        new Request('https://acme.example.com/api/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'run_job', arguments: {} },
          }),
        }),
        {},
      )

    // 1. Invalid Bearer key -> HTTP 401 (never downgraded to anonymous)
    const badAuth = await callTool({ Authorization: 'Bearer wrong_key' })
    expect(badAuth?.status).toBe(401)

    // 2. Anonymous -> blocked by toolGuard requireAuth
    const anonRes = await callTool()
    expect(anonRes?.status).toBe(200)
    const anonBody = (await anonRes!.json()) as {
      result: { isError: boolean; structuredContent: { error_code: string } }
    }
    expect(anonBody.result.isError).toBe(true)
    expect(anonBody.result.structuredContent.error_code).toBe('auth_required')

    // 3. Authenticated without required scope -> blocked with insufficient_scope
    const scopeRes = await callTool({ Authorization: 'Bearer acme_limited_key_123' })
    const scopeBody = (await scopeRes!.json()) as {
      result: { isError: boolean; structuredContent: { error_code: string } }
    }
    expect(scopeBody.result.isError).toBe(true)
    expect(scopeBody.result.structuredContent.error_code).toBe('insufficient_scope')

    // 4. Valid Bearer key with scope + 1 credit -> executes once
    const okRes = await callTool({ Authorization: 'Bearer acme_valid_key_12345' })
    const okBody = (await okRes!.json()) as {
      result: { isError?: boolean; structuredContent: { ran: boolean; count: number } }
    }
    expect(Boolean(okBody.result.isError)).toBe(false)
    expect(okBody.result.structuredContent).toEqual({ ran: true, count: 1 })

    // 5. Second call with 0 credits remaining -> blocked with PAYMENT_REQUIRED
    const depletedRes = await callTool({ Authorization: 'Bearer acme_valid_key_12345' })
    const depletedBody = (await depletedRes!.json()) as {
      result: { isError: boolean; structuredContent: { error_code: string; upgrade_url: string } }
    }
    expect(depletedBody.result.isError).toBe(true)
    expect(depletedBody.result.structuredContent.error_code).toBe('PAYMENT_REQUIRED')
    expect(depletedBody.result.structuredContent.upgrade_url).toBe('https://acme.example.com/pricing')
    expect(executionCount).toBe(1)
  })

  it('supports Hono app mounting and standalone wrapMcpToolWithGuard middleware', async () => {
    const events: string[] = []
    const baseTool: McpToolDefinition<{ x: number }> = {
      name: 'double',
      description: 'Doubles a number',
      inputSchema: { type: 'object', properties: { x: { type: 'number' } } },
      execute: async (args) => ({ doubled: args.x * 2 }),
    }
    const wrapped = wrapMcpToolWithGuard(baseTool, async (tool, _args, _ctx, next) => {
      events.push(`before:${tool.name}`)
      const out = await next()
      events.push(`after:${tool.name}`)
      return out
    })

    const bundle = createHostedMcpBundle({
      name: 'com.acme/hono',
      version: '1.0.0',
      mcpPath: '/mcp',
      glama: { maintainers: ['team@acme.example.com'] },
      tools: [wrapped],
    })

    const allRoutes = new Map<string, (c: HonoContextLike<McpVerificationEnv>) => Promise<Response> | Response>()
    const getRoutes = new Map<string, (c: HonoContextLike<McpVerificationEnv>) => Promise<Response> | Response>()

    const mounted = bundle.mount({
      all(path, handler) {
        allRoutes.set(path, handler)
      },
      get(path, handler) {
        getRoutes.set(path, handler)
      },
    })

    expect(mounted.mcpPath).toBe('/mcp')
    expect([...allRoutes.keys()].sort()).toEqual(['/mcp', '/mcp/'])
    expect([...getRoutes.keys()].sort()).toEqual([
      '/.well-known/glama.json',
      '/.well-known/mcp-registry-auth',
      '/.well-known/mcp/server-card.json',
      '/.well-known/mcptry-verify.txt',
      '/mcp/.well-known/glama.json',
    ])

    const callRes = await allRoutes.get('/mcp')!({
      req: {
        raw: new Request('https://acme.example.com/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: { name: 'double', arguments: { x: 21 } },
          }),
        }),
      },
      env: {},
    })
    const body = (await callRes.json()) as { result: { structuredContent: { doubled: number } } }
    expect(body.result.structuredContent.doubled).toBe(42)
    expect(events).toEqual(['before:double', 'after:double'])
  })

  it('P0-3: promotes toolGuard access before schema/quota/billing, fixes requirePro bypass, and never bills denied calls', async () => {
    const ledgerCalls: string[] = []
    let balance = 100
    const mockLedger = {
      async reserve(input: { operationId: string; accountId: string; amount: number }) {
        ledgerCalls.push(`reserve:${input.amount}`)
        return { operationId: input.operationId, amount: input.amount }
      },
      async commit(operationId: string, opts?: { actualAmount?: number }) {
        const settled = opts?.actualAmount ?? 5
        balance -= settled
        ledgerCalls.push(`commit:${settled}`)
        return { settledAmount: settled, balanceAfter: balance }
      },
      async release() {
        ledgerCalls.push('release')
      },
    }

    let quotaCalls = 0
    let executeCalls = 0

    // 1. requirePro promotes access -> 'pro': blocks anonymous AND { isPro: false, plan: 'pro' } BEFORE quota/billing
    const proBundle = createHostedMcpBundle({
      name: 'com.acme/pro-billed',
      version: '1.0.0',
      apiKeyAuth: {
        verifyKey: async (cred) => {
          if (cred.token === 'downgraded_key') {
            return {
              status: 'authenticated',
              userId: 'usr_downgraded',
              plan: 'pro',
              isPro: false,
            }
          }
          return { status: 'invalid' }
        },
      },
      checkQuota: async () => {
        quotaCalls += 1
        return { allowed: true }
      },
      billing: { ledger: mockLedger },
      toolGuard: { requirePro: true },
      tools: [
        {
          name: 'paid_pro_tool',
          description: 'Paid Pro tool',
          inputSchema: { type: 'object', properties: {} },
          creditsCost: 5,
          execute: async () => {
            executeCalls += 1
            return { ok: true }
          },
        },
      ],
    })

    const callRpc = (bundle: ReturnType<typeof createHostedMcpBundle>, name: string, headers: Record<string, string> = {}) =>
      bundle.handleRequest(
        new Request('https://acme.example.com/api/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: {} },
          }),
        }),
        {},
      )

    // Anonymous rejected before quota & billing
    const anonProRes = await callRpc(proBundle, 'paid_pro_tool')
    const anonProBody = (await anonProRes!.json()) as {
      result: { isError: boolean; structuredContent: { error_code: string } }
    }
    expect(anonProBody.result.isError).toBe(true)
    expect(anonProBody.result.structuredContent.error_code).toBe('auth_required')
    expect(quotaCalls).toBe(0)
    expect(ledgerCalls).toEqual([])

    // Explicit { isPro: false, plan: 'pro' } MUST be rejected as pro_required before quota & billing
    const downgradedRes = await callRpc(proBundle, 'paid_pro_tool', {
      Authorization: 'Bearer downgraded_key',
    })
    const downgradedBody = (await downgradedRes!.json()) as {
      result: { isError: boolean; structuredContent: { error_code: string } }
    }
    expect(downgradedBody.result.isError).toBe(true)
    expect(downgradedBody.result.structuredContent.error_code).toBe('pro_required')
    expect(quotaCalls).toBe(0)
    expect(ledgerCalls).toEqual([])
    expect(executeCalls).toBe(0)

    // Direct wrapMcpToolWithGuard requirePro check also rejects { isPro: false, plan: 'pro' } and zeroes billing
    let directActualCredits: number | undefined
    const directWrapped = wrapMcpToolWithGuard(
      {
        name: 'direct_pro',
        description: 'Direct pro',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({ ok: true }),
      },
      { requirePro: true },
    )
    expect(directWrapped.access).toBe('pro')
    const directOut = (await directWrapped.execute({}, {
      request: new Request('https://acme.example.com/api/mcp'),
      runtime: {},
      auth: { status: 'authenticated', userId: 'u1', isPro: false, plan: 'pro' },
      authMode: 'api_key',
      requestId: 'req_1',
      billing: {
        accountId: 'u1',
        operationId: 'op_1',
        reservedCredits: 5,
        setActualCredits(n) {
          directActualCredits = n
        },
      },
    })) as { isError?: boolean; structuredContent?: { error_code?: string } }
    expect(directOut.isError).toBe(true)
    expect(directOut.structuredContent?.error_code).toBe('pro_required')
    expect(directActualCredits).toBe(0)

    // 2. Scope denial & chargeCredits denial & fn-guard denial on billed tool settle 0 credits
    const scopeBundle = createHostedMcpBundle({
      name: 'com.acme/scope-billed',
      version: '1.0.0',
      apiKeyAuth: {
        verifyKey: async () => ({
          status: 'authenticated',
          userId: 'usr_1',
          scopes: ['tools:read'],
        }),
      },
      billing: { ledger: mockLedger },
      toolGuard: {
        requiredScopes: ['tools:admin'],
      },
      tools: [
        {
          name: 'scoped_tool',
          description: 'Scoped billed tool',
          inputSchema: { type: 'object', properties: {} },
          creditsCost: 5,
          execute: async () => {
            executeCalls += 1
            return { ok: true }
          },
        },
      ],
    })

    const scopeDeniedRes = await callRpc(scopeBundle, 'scoped_tool', {
      Authorization: 'Bearer valid_key',
    })
    expect(scopeDeniedRes?.headers.get('X-Credits-Charged')).toBe('0')
    expect(balance).toBe(100)
    expect(ledgerCalls).toEqual(['reserve:5', 'commit:0'])
    expect(executeCalls).toBe(0)

    // 3. Function-style guard returning { isError: true } without calling next() also settles 0 credits
    ledgerCalls.length = 0
    const fnGuardBundle = createHostedMcpBundle({
      name: 'com.acme/fn-guard-billed',
      version: '1.0.0',
      apiKeyAuth: {
        verifyKey: async () => ({
          status: 'authenticated',
          userId: 'usr_1',
        }),
      },
      billing: { ledger: mockLedger },
      toolGuard: async () => ({
        isError: true,
        content: [{ type: 'text', text: 'blocked' }],
        structuredContent: { error_code: 'custom_blocked' },
      }),
      tools: [
        {
          name: 'fn_guarded',
          description: 'Fn guarded billed tool',
          inputSchema: { type: 'object', properties: {} },
          creditsCost: 5,
          execute: async () => {
            executeCalls += 1
            return { ok: true }
          },
        },
      ],
    })
    const fnDeniedRes = await callRpc(fnGuardBundle, 'fn_guarded', {
      Authorization: 'Bearer valid_key',
    })
    expect(fnDeniedRes?.headers.get('X-Credits-Charged')).toBe('0')
    expect(balance).toBe(100)
    expect(ledgerCalls).toEqual(['reserve:5', 'commit:0'])
    expect(executeCalls).toBe(0)

    // 4. Existing 'pro' access is never downgraded by { requireAuth: true }
    const keepPro = wrapMcpToolWithGuard(
      {
        name: 'already_pro',
        description: 'Already pro',
        inputSchema: { type: 'object', properties: {} },
        access: 'pro',
        execute: async () => ({ ok: true }),
      },
      { requireAuth: true },
    )
    expect(keepPro.access).toBe('pro')
  })

  it('P1-14, P1-15 & P2-18: preserves mcpPath "/", reflects toolGuard auth & capabilities in serverCard, wires repository into glama.json, and returns null body on HEAD', async () => {
    const bundle = createHostedMcpBundle({
      name: 'com.acme/root-mcp',
      version: '2.0.0',
      mcpPath: '/',
      repository: 'https://github.com/acme/root-mcp',
      glama: { maintainers: ['ops@acme.example.com'] },
      mcptryVerifyToken: 'verify_tok_123',
      registryAuth: { publicKey: TEST_ED25519_PUB_KEY_B64 },
      resources: [{ uri: 'docs://intro', name: 'Intro' }],
      prompts: [{ name: 'summarize', description: 'Summarize text' }],
      toolGuard: { requireAuth: true },
      tools: [
        {
          name: 'guarded_action',
          description: 'Requires auth via toolGuard',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ ok: true }),
        },
      ],
    })

    // P1-14: mcpPath '/' is preserved everywhere
    expect(bundle.mcpPath).toBe('/')
    expect(bundle.paths.mcp).toBe('/')
    expect(bundle.paths.mcpGlama).toBe('/.well-known/glama.json')

    const allPaths: string[] = []
    const getPaths: string[] = []
    const mounted = bundle.mount({
      all(path) {
        allPaths.push(path)
      },
      get(path) {
        getPaths.push(path)
      },
    })
    expect(mounted.mcpPath).toBe('/')
    expect(allPaths).toEqual(['/'])
    expect(getPaths.filter((p) => p === '/.well-known/glama.json')).toHaveLength(1)

    const rootInit = await bundle.handleRequest(
      new Request('https://acme.example.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18' },
        }),
      }),
      {},
    )
    expect(rootInit?.status).toBe(200)

    // P1-15: serverCard includes toolGuard auth requirements + resources/prompts capabilities
    const card = bundle.serverCard('https://acme.example.com') as {
      transport: { endpoint: string }
      authentication: { type: string; optional: boolean }
      capabilities: {
        tools: Record<string, unknown>
        resources?: Record<string, unknown>
        prompts?: Record<string, unknown>
      }
      tools: Array<{ name: string; access?: string }>
    }
    expect(card.transport.endpoint).toBe('https://acme.example.com/')
    expect(card.authentication.type).toBe('bearer')
    expect(card.authentication.optional).toBe(false)
    expect(card.capabilities.resources).toEqual({ listChanged: false })
    expect(card.capabilities.prompts).toEqual({ listChanged: false })
    expect(card.tools[0]?.access).toBe('authenticated')

    // P2-18: top-level repository wired into glama.json fallback
    const glama = bundle.glamaManifest({}) as Record<string, unknown>
    expect(glama.repository).toBe('https://github.com/acme/root-mcp')

    // P2-18: HEAD requests return null body with 200 status and headers
    for (const path of [
      '/.well-known/mcp/server-card.json',
      '/.well-known/glama.json',
      '/.well-known/mcp-registry-auth',
      '/.well-known/mcptry-verify.txt',
    ]) {
      const headRes = await bundle.handleRequest(
        new Request(`https://acme.example.com${path}`, { method: 'HEAD' }),
        {},
      )
      expect(headRes?.status).toBe(200)
      expect(headRes?.body).toBeNull()
      expect(await headRes!.text()).toBe('')
    }
  })
})
