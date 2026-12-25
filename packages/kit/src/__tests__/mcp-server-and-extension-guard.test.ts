import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineTracking, type FirstPartyEvent } from '@aisaaskit/core'
import {
  buildMcpQuotaError,
  createHonoMcpRoute,
  createMcpServerHandler,
  extractMcpApiKey,
  renderGlamaManifest,
  renderMcpRegistryAuth,
  renderMcpServerCard,
  type McpTelemetryEvent,
} from '../mcp-server.js'
import {
  createExtensionOriginGuard,
  isAllowedExtensionOrigin,
  parseChromeExtensionId,
} from '../http.js'
import {
  createAnalyticsIngestHandler,
  FIRST_CLASS_ATTRIBUTION_CHANNELS,
  normalizeAttributionChannel,
  recordServerEvent,
  resolveAttributionChannel,
} from '../analytics.js'
import {
  classifyTraffic,
  handleCollectEvents,
  type TrackingConfig,
  type TrackingEnvBindings,
} from '../tracking.js'
import * as kitIndex from '../index.js'

function mcpPost(
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request('https://demo.example.com/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

describe('@aisaaskit/kit/mcp-server — Streamable HTTP, Auth Tiers, Quota & Telemetry', () => {
  const telemetryEvents: McpTelemetryEvent[] = []
  let quotaAllowed = true

  const handler = createMcpServerHandler({
    name: 'demo-mcp',
    version: '1.2.0',
    title: 'Demo MCP',
    description: 'Demo stateless MCP server',
    websiteUrl: 'https://demo.example.com',
    docsUrl: 'https://demo.example.com/docs/mcp',
    endpoint: 'https://demo.example.com/api/mcp',
    freeApiKeyUrl: 'https://demo.example.com/account',
    upgradeUrl: 'https://demo.example.com/pricing',
    tools: [
      {
        name: 'ping_public',
        description: 'Public read-only ping tool',
        access: 'public',
        inputSchema: { type: 'object', properties: { echo: { type: 'string' } } },
        execute: async (args) => ({ echoed: args.echo ?? 'ok' }),
      },
      {
        name: 'scan_trial',
        description: 'Trial-tier tool with quota enforcement',
        access: 'trial',
        schema: z.object({ url: z.string().url() }),
        inputSchema: {
          type: 'object',
          properties: { url: { type: 'string' } },
          required: ['url'],
        },
        execute: async (args, ctx) => ({
          scanned: args.url,
          authMode: ctx.authMode,
        }),
      },
      {
        name: 'saved_reports',
        description: 'Authenticated-only tool',
        access: 'authenticated',
        inputSchema: { type: 'object', properties: {} },
        execute: async (_args, ctx) => ({
          userId: ctx.auth.status === 'authenticated' ? ctx.auth.userId : null,
        }),
      },
      {
        name: 'deep_audit',
        description: 'Pro-only tool',
        access: 'pro',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({ tier: 'pro', ok: true }),
      },
    ],
    authenticate: async (req) => {
      const cred = extractMcpApiKey(req)
      if (!cred) return { status: 'anonymous' }
      if (cred.token === 'ak_free_123456') {
        return {
          status: 'authenticated',
          userId: 'u_free',
          actorKey: 'user:u_free',
          plan: 'free',
          isPro: false,
          keyPrefix: 'ak_free_',
        }
      }
      if (cred.token === 'ak_pro_987654') {
        return {
          status: 'authenticated',
          userId: 'u_pro',
          actorKey: 'user:u_pro',
          plan: 'pro',
          isPro: true,
          keyPrefix: 'ak_pro_9',
        }
      }
      return { status: 'invalid', reason: 'API key revoked' }
    },
    checkQuota: async ({ authMode, tool }) => {
      if (!quotaAllowed) {
        return {
          allowed: false,
          limitScope: authMode === 'trial' ? 'anonymous_trial' : authMode,
          limit: 3,
          remaining: 0,
          resetsAt: '2026-12-25T00:00:00.000Z',
          message: `Daily quota exceeded for ${tool}`,
        }
      }
      return { allowed: true, remaining: 2, limit: 3 }
    },
    onTelemetry: (evt) => {
      telemetryEvents.push(evt)
    },
  })

  it('handles OPTIONS preflight, GET SSE 405 vs JSON discovery, DELETE 405/204, and 128 KiB body limit (413)', async () => {
    telemetryEvents.length = 0

    // OPTIONS 204 with spec-compliant CORS headers
    const optRes = await handler(
      new Request('https://demo.example.com/api/mcp', { method: 'OPTIONS' }),
    )
    expect(optRes.status).toBe(204)
    expect(optRes.headers.get('access-control-allow-origin')).toBe('*')
    expect(optRes.headers.get('access-control-allow-methods')).toContain('DELETE')
    const allowHeaders = optRes.headers.get('access-control-allow-headers') ?? ''
    for (const h of [
      'MCP-Protocol-Version',
      'Mcp-Session-Id',
      'Last-Event-ID',
      'Authorization',
      'X-API-Key',
    ]) {
      expect(allowHeaders).toContain(h)
    }
    expect(optRes.headers.get('cache-control')).toBe('no-store')

    // GET with Accept: text/event-stream -> 405 + Allow: POST, OPTIONS
    const getSse = await handler(
      new Request('https://demo.example.com/api/mcp', {
        method: 'GET',
        headers: { accept: 'text/event-stream' },
      }),
    )
    expect(getSse.status).toBe(405)
    expect(getSse.headers.get('allow')).toBe('POST, OPTIONS')

    // GET JSON discovery doc
    const pending: Promise<unknown>[] = []
    const getDoc = await handler(
      new Request('https://demo.example.com/api/mcp', {
        method: 'GET',
        headers: { accept: 'application/json' },
      }),
      undefined,
      { waitUntil: (p) => void pending.push(p) },
    )
    expect(getDoc.status).toBe(200)
    const doc = (await getDoc.json()) as Record<string, unknown>
    expect(doc.name).toBe('demo-mcp')
    expect(doc.protocolVersions).toEqual(['2025-06-18', '2025-03-26'])
    expect(Array.isArray(doc.tools)).toBe(true)
    await Promise.all(pending)
    expect(telemetryEvents.at(-1)).toMatchObject({ kind: 'handshake', method: 'discover' })

    // DELETE default 405 and configurable 204
    const del405 = await handler(
      new Request('https://demo.example.com/api/mcp', { method: 'DELETE' }),
    )
    expect(del405.status).toBe(405)
    expect(del405.headers.get('allow')).toBe('POST, OPTIONS')

    const del204Handler = createMcpServerHandler({
      name: 'del-test',
      version: '1.0.0',
      tools: [],
      deleteStatus: 204,
    })
    const del204 = await del204Handler(
      new Request('https://demo.example.com/api/mcp', { method: 'DELETE' }),
    )
    expect(del204.status).toBe(204)

    // Body size limit -> HTTP 413
    const hugeBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { pad: 'x'.repeat(130 * 1024) },
    })
    const tooLarge = await handler(mcpPost(hugeBody))
    expect(tooLarge.status).toBe(413)
  })

  it('negotiates protocol versions (2025-03-26 & 2025-06-18), handles notifications, lists, ping, and keeps handshakes separate from tool_call telemetry', async () => {
    telemetryEvents.length = 0
    const pending: Promise<unknown>[] = []
    const execCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) }

    // 1. initialize echoing 2025-03-26
    const init326 = await handler(
      mcpPost({
        jsonrpc: '2.0',
        id: 'init-1',
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'Claude Desktop', version: '0.9.1' },
        },
      }),
      undefined,
      execCtx,
    )
    expect(init326.status).toBe(200)
    expect(init326.headers.get('mcp-protocol-version')).toBe('2025-03-26')
    const init326Body = (await init326.json()) as { result: Record<string, unknown> }
    expect(init326Body.result.protocolVersion).toBe('2025-03-26')

    // 2. initialize echoing 2025-06-18 and fallback for unsupported version
    const init618 = await handler(
      mcpPost({
        jsonrpc: '2.0',
        id: 'init-2',
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Cursor', version: '1.0' } },
      }),
      undefined,
      execCtx,
    )
    expect(((await init618.json()) as { result: { protocolVersion: string } }).result.protocolVersion).toBe(
      '2025-06-18',
    )

    const initFallback = await handler(
      mcpPost({
        jsonrpc: '2.0',
        id: 'init-3',
        method: 'initialize',
        params: { protocolVersion: '1999-01-01' },
      }),
      undefined,
      execCtx,
    )
    expect(
      ((await initFallback.json()) as { result: { protocolVersion: string } }).result.protocolVersion,
    ).toBe('2025-06-18')

    // 3. notifications/* without id -> 202; with id -> 200 {}
    const notifNoId = await handler(
      mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      undefined,
      execCtx,
    )
    expect(notifNoId.status).toBe(202)

    const notifWithId = await handler(
      mcpPost({ jsonrpc: '2.0', id: 'n-1', method: 'notifications/initialized' }),
      undefined,
      execCtx,
    )
    expect(notifWithId.status).toBe(200)
    expect(await notifWithId.json()).toEqual({ jsonrpc: '2.0', id: 'n-1', result: {} })

    // 4. ping, tools/list, resources/list, resources/templates/list, prompts/list
    const pingRes = await handler(mcpPost({ jsonrpc: '2.0', id: 'p', method: 'ping' }), undefined, execCtx)
    expect(await pingRes.json()).toEqual({ jsonrpc: '2.0', id: 'p', result: {} })

    const toolsRes = await handler(
      mcpPost({ jsonrpc: '2.0', id: 'tl', method: 'tools/list' }),
      undefined,
      execCtx,
    )
    const toolsJson = (await toolsRes.json()) as { result: { tools: Array<{ name: string }> } }
    expect(toolsJson.result.tools.map((t) => t.name)).toEqual([
      'ping_public',
      'scan_trial',
      'saved_reports',
      'deep_audit',
    ])

    for (const [method, key] of [
      ['resources/list', 'resources'],
      ['resources/templates/list', 'resourceTemplates'],
      ['prompts/list', 'prompts'],
    ] as const) {
      const r = await handler(mcpPost({ jsonrpc: '2.0', id: method, method }), undefined, execCtx)
      const j = (await r.json()) as { result: Record<string, unknown> }
      expect(j.result[key]).toEqual([])
    }

    await Promise.all(pending)
    expect(telemetryEvents.length).toBeGreaterThan(0)
    expect(telemetryEvents.every((e) => e.kind === 'handshake')).toBe(true)
    const initTelemetry = telemetryEvents.find(
      (e) => e.kind === 'handshake' && e.method === 'initialize' && e.clientName === 'Claude Desktop',
    )
    expect(initTelemetry).toMatchObject({
      kind: 'handshake',
      method: 'initialize',
      clientName: 'Claude Desktop',
      clientVersion: '0.9.1',
      protocolVersion: '2025-03-26',
    })
  })

  it('NEVER silently downgrades invalid Bearer / X-API-Key to anonymous (returns 401 invalid_api_key) and enforces 3-tier access + quota', async () => {
    telemetryEvents.length = 0
    quotaAllowed = true
    const pending: Promise<unknown>[] = []
    const execCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) }

    // Invalid Bearer on a PUBLIC tool -> MUST return HTTP 401 invalid_api_key, never anonymous!
    const badBearer = await handler(
      mcpPost(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ping_public', arguments: {} } },
        { authorization: 'Bearer sk_invalid_000' },
      ),
      undefined,
      execCtx,
    )
    expect(badBearer.status).toBe(401)
    const badBearerBody = (await badBearer.json()) as {
      error_code: string
      error: { data: { error_code: string } }
    }
    expect(badBearerBody.error_code).toBe('invalid_api_key')
    expect(badBearerBody.error.data.error_code).toBe('invalid_api_key')

    // Invalid X-API-Key when authenticate returns null -> MUST also return HTTP 401!
    const nullAuthHandler = createMcpServerHandler({
      name: 'null-auth',
      version: '1.0.0',
      tools: [
        {
          name: 'open_tool',
          description: 'Open tool',
          access: 'public',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ ok: true }),
        },
      ],
      authenticate: async () => null,
    })
    const badXApiKey = await nullAuthHandler(
      mcpPost(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open_tool', arguments: {} } },
        { 'x-api-key': 'bad_key_123' },
      ),
    )
    expect(badXApiKey.status).toBe(401)
    expect(((await badXApiKey.json()) as { error_code: string }).error_code).toBe('invalid_api_key')

    // Authenticated tool without key -> structured isError with free_api_key_url & upgrade_url
    const noAuth = await handler(
      mcpPost({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'saved_reports', arguments: {} },
      }),
      undefined,
      execCtx,
    )
    expect(noAuth.status).toBe(200)
    const noAuthBody = (await noAuth.json()) as {
      result: { isError: boolean; structuredContent: Record<string, unknown> }
    }
    expect(noAuthBody.result.isError).toBe(true)
    expect(noAuthBody.result.structuredContent).toMatchObject({
      error_code: 'auth_required',
      free_api_key_url: 'https://demo.example.com/account',
      upgrade_url: 'https://demo.example.com/pricing',
    })

    // Pro tool with free API key -> pro_required
    const freeOnPro = await handler(
      mcpPost(
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'deep_audit', arguments: {} } },
        { 'x-api-key': 'ak_free_123456' },
      ),
      undefined,
      execCtx,
    )
    const freeOnProBody = (await freeOnPro.json()) as {
      result: { isError: boolean; structuredContent: Record<string, unknown> }
    }
    expect(freeOnProBody.result.isError).toBe(true)
    expect(freeOnProBody.result.structuredContent.error_code).toBe('pro_required')

    // Pro tool with Pro Bearer key -> succeeds and emits tool_call telemetry with keyPrefix & authMode='pro'
    const proOk = await handler(
      mcpPost(
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'deep_audit', arguments: {} } },
        { authorization: 'Bearer ak_pro_987654' },
      ),
      undefined,
      execCtx,
    )
    const proOkBody = (await proOk.json()) as {
      result: { isError?: boolean; structuredContent: Record<string, unknown>; content: Array<{ text: string }> }
    }
    expect(proOkBody.result.isError).toBeUndefined()
    expect(proOkBody.result.structuredContent).toEqual({ tier: 'pro', ok: true })
    expect(JSON.parse(proOkBody.result.content[0]!.text)).toEqual({ tier: 'pro', ok: true })

    // Trial quota exceeded -> buildMcpQuotaError dual content + structuredContent
    quotaAllowed = false
    const quotaHit = await handler(
      mcpPost({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'scan_trial', arguments: { url: 'https://shop.example.com' } },
      }),
      undefined,
      execCtx,
    )
    const quotaBody = (await quotaHit.json()) as {
      result: { isError: boolean; content: Array<{ text: string }>; structuredContent: Record<string, unknown> }
    }
    expect(quotaBody.result.isError).toBe(true)
    expect(quotaBody.result.structuredContent).toMatchObject({
      error_code: 'quota_exceeded',
      limit_scope: 'anonymous_trial',
      resets_at: '2026-12-25T00:00:00.000Z',
      upgrade_url: 'https://demo.example.com/pricing',
      free_api_key_url: 'https://demo.example.com/account',
    })
    expect(JSON.parse(quotaBody.result.content[0]!.text)).toEqual(quotaBody.result.structuredContent)

    await Promise.all(pending)
    const proCallEvt = telemetryEvents.find(
      (e) => e.kind === 'tool_call' && e.tool === 'deep_audit' && e.ok === true,
    )
    expect(proCallEvt).toMatchObject({
      kind: 'tool_call',
      tool: 'deep_audit',
      authMode: 'pro',
      ok: true,
      isError: false,
      status: 200,
      keyPrefix: 'ak_pro_9',
    })
  })

  it('renders registry auth, glama manifest, server card, buildMcpQuotaError, and Hono adapter + index exports', async () => {
    expect(renderMcpRegistryAuth('AbCdEf1234567890+/==')).toBe(
      'v=MCPv1; k=ed25519; p=AbCdEf1234567890+/==',
    )
    expect(() => renderMcpRegistryAuth('   ')).toThrow()
    expect(() => renderMcpRegistryAuth('not valid!@#')).toThrow()

    const glama = renderGlamaManifest({
      maintainers: ['maintainer'],
      name: 'demo-mcp',
      mcpUrl: 'https://demo.example.com/api/mcp',
    })
    expect(glama).toMatchObject({
      $schema: 'https://glama.ai/mcp/schemas/connector.json',
      maintainers: ['maintainer'],
      name: 'demo-mcp',
    })

    const card = renderMcpServerCard({
      name: 'demo-mcp',
      version: '1.0.0',
      endpoint: 'https://demo.example.com/api/mcp',
      tools: [{ name: 'ping', description: 'Ping', access: 'public' }],
    })
    expect(card).toMatchObject({
      name: 'demo-mcp',
      transport: { type: 'streamable-http', endpoint: 'https://demo.example.com/api/mcp' },
      remotes: [{ type: 'streamable-http', url: 'https://demo.example.com/api/mcp' }],
    })

    const qErr = buildMcpQuotaError({
      limitScope: 'daily_free',
      upgradeUrl: 'https://demo.example.com/pricing',
      freeApiKeyUrl: 'https://demo.example.com/keys',
      resetsAt: '2026-12-25T00:00:00.000Z',
    })
    expect(qErr.isError).toBe(true)
    expect(qErr.structuredContent?.limit_scope).toBe('daily_free')

    const honoRoute = createHonoMcpRoute({ name: 'hono-mcp', version: '1.0.0', tools: [] })
    const res = await honoRoute({
      req: { raw: mcpPost({ jsonrpc: '2.0', id: 1, method: 'ping' }) },
      get executionCtx(): never {
        throw new Error('no executionCtx in Node')
      },
    })
    expect(res.status).toBe(200)

    expect(kitIndex.mcpServer.createMcpServerHandler).toBe(createMcpServerHandler)
    expect(kitIndex.createMcpServerHandler).toBe(createMcpServerHandler)
    expect(kitIndex.createExtensionOriginGuard).toBe(createExtensionOriginGuard)
    expect(kitIndex.isAllowedExtensionOrigin).toBe(isAllowedExtensionOrigin)
  })

  it('enforces P0 CSRF Origin rejection (403), Content-Type gate (415), and Vary: Origin', async () => {
    const fnCorsHandler = createMcpServerHandler({
      name: 'cors-fn-mcp',
      version: '1.0.0',
      corsOrigin: (origin) => (origin === 'https://trusted.example.com' ? origin : null),
      tools: [],
    })

    // Disallowed Origin on POST -> 403 JSON-RPC -32600 + Vary: Origin (no ACAO)
    const badOriginRes = await fnCorsHandler(
      mcpPost(
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { origin: 'https://evil.example.com' },
      ),
    )
    expect(badOriginRes.status).toBe(403)
    expect(badOriginRes.headers.get('vary')).toBe('Origin')
    expect(badOriginRes.headers.get('access-control-allow-origin')).toBeNull()
    const badOriginBody = (await badOriginRes.json()) as { error: { code: number; message: string } }
    expect(badOriginBody.error.code).toBe(-32600)
    expect(badOriginBody.error.message).toBe('Origin not allowed')

    // Allowed Origin on POST -> 200 + echoed ACAO + Vary: Origin
    const okOriginRes = await fnCorsHandler(
      mcpPost(
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { origin: 'https://trusted.example.com' },
      ),
    )
    expect(okOriginRes.status).toBe(200)
    expect(okOriginRes.headers.get('access-control-allow-origin')).toBe('https://trusted.example.com')
    expect(okOriginRes.headers.get('vary')).toBe('Origin')

    // OPTIONS without Origin still includes Vary: Origin when corsOrigin is a function or non-* string
    const optFn = await fnCorsHandler(
      new Request('https://demo.example.com/api/mcp', { method: 'OPTIONS' }),
    )
    expect(optFn.headers.get('vary')).toBe('Origin')

    const strCorsHandler = createMcpServerHandler({
      name: 'cors-str-mcp',
      version: '1.0.0',
      corsOrigin: 'https://app.example.com',
      tools: [],
    })
    const strBadOrigin = await strCorsHandler(
      mcpPost({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://other.example.com' }),
    )
    expect(strBadOrigin.status).toBe(403)
    expect(strBadOrigin.headers.get('vary')).toBe('Origin')

    // Content-Type gate: reject text/plain, form-urlencoded, missing Content-Type -> 415 + baseCors
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', '']) {
      const headers: Record<string, string> = { origin: 'https://trusted.example.com' }
      if (ct) headers['content-type'] = ct
      const res = await fnCorsHandler(
        new Request('https://demo.example.com/api/mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        }),
      )
      expect(res.status).toBe(415)
      expect(res.headers.get('vary')).toBe('Origin')
      expect(res.headers.get('access-control-allow-origin')).toBe('https://trusted.example.com')
    }

    // application/json; charset=utf-8 passes
    const jsonCharset = await fnCorsHandler(
      new Request('https://demo.example.com/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': '  Application/JSON; charset=utf-8 ',
          origin: 'https://trusted.example.com',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
    )
    expect(jsonCharset.status).toBe(200)
  })

  it('cancels streaming body read immediately once maxBodyBytes is exceeded (413)', async () => {
    const smallLimitHandler = createMcpServerHandler({
      name: 'bounded-mcp',
      version: '1.0.0',
      maxBodyBytes: 64,
      tools: [],
    })

    let pulls = 0
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        controller.enqueue(new Uint8Array(40).fill(97))
      },
      cancel() {
        cancelled = true
      },
    })

    const req = new Request('https://demo.example.com/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': '10', // spoofed small content-length
      },
      body: stream,
      // @ts-expect-error duplex required by Node undici for streaming Request bodies
      duplex: 'half',
    })

    const res = await smallLimitHandler(req)
    expect(res.status).toBe(413)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThanOrEqual(3)
  })

  it('isolates authenticate & checkQuota exceptions with 500 -32603 + telemetry and passes Zod-validated args to checkQuota', async () => {
    const events: McpTelemetryEvent[] = []
    let capturedQuotaArgs: Record<string, unknown> | null = null

    const quotaValidatedHandler = createMcpServerHandler({
      name: 'validated-quota-mcp',
      version: '1.0.0',
      tools: [
        {
          name: 'search',
          description: 'Search',
          schema: z.object({
            query: z.string().trim(),
            limit: z.coerce.number().default(10),
          }),
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          execute: async (args) => ({ args }),
        },
      ],
      checkQuota: async (ctx) => {
        capturedQuotaArgs = ctx.args
        return { allowed: true }
      },
    })

    const okRes = await quotaValidatedHandler(
      mcpPost({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: '  shoes  ', limit: '25', extra: 'strip-me' } },
      }),
    )
    expect(okRes.status).toBe(200)
    expect(capturedQuotaArgs).toEqual({ query: 'shoes', limit: 25 })

    // Throwing authenticate hook
    const authThrowHandler = createMcpServerHandler({
      name: 'auth-throw-mcp',
      version: '1.0.0',
      corsOrigin: 'https://client.example.com',
      exposeInternalErrors: false,
      tools: [
        {
          name: 'ping',
          description: 'Ping',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ ok: true }),
        },
      ],
      authenticate: async () => {
        throw new Error('secret-db-connection-failed')
      },
      onTelemetry: (e) => void events.push(e),
    })

    const authErrRes = await authThrowHandler(
      mcpPost(
        { jsonrpc: '2.0', id: 'a1', method: 'tools/call', params: { name: 'ping', arguments: {} } },
        { origin: 'https://client.example.com' },
      ),
    )
    expect(authErrRes.status).toBe(500)
    expect(authErrRes.headers.get('access-control-allow-origin')).toBe('https://client.example.com')
    const authErrJson = (await authErrRes.json()) as { error: { code: number; message: string } }
    expect(authErrJson.error.code).toBe(-32603)
    expect(authErrJson.error.message).not.toContain('secret-db-connection-failed')

    // Throwing checkQuota hook with exposeInternalErrors: true
    const quotaThrowHandler = createMcpServerHandler({
      name: 'quota-throw-mcp',
      version: '1.0.0',
      exposeInternalErrors: true,
      tools: [
        {
          name: 'ping',
          description: 'Ping',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ ok: true }),
        },
      ],
      checkQuota: async () => {
        throw new Error('quota-kv-timeout')
      },
      onTelemetry: (e) => void events.push(e),
    })

    const quotaErrRes = await quotaThrowHandler(
      mcpPost({
        jsonrpc: '2.0',
        id: 'q1',
        method: 'tools/call',
        params: { name: 'ping', arguments: {} },
      }),
    )
    expect(quotaErrRes.status).toBe(500)
    const quotaErrJson = (await quotaErrRes.json()) as { error: { code: number; message: string } }
    expect(quotaErrJson.error.code).toBe(-32603)
    expect(quotaErrJson.error.message).toBe('quota-kv-timeout')
    await new Promise((r) => setTimeout(r, 10))
    expect(events.some((e) => e.kind === 'tool_call' && e.errorCode === 'authentication_error')).toBe(true)
    expect(events.some((e) => e.kind === 'tool_call' && e.errorCode === 'quota_check_error')).toBe(true)
  })

  it('enforces MCP 2025-06-18 & JSON-RPC 2.0 compliance, auth header precedence, isPro override, and GET discovery card details', async () => {
    // 1. Unsupported MCP-Protocol-Version rejected on non-initialize, allowed on initialize
    const badProto = await handler(
      mcpPost(
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { 'mcp-protocol-version': '2024-11-05' },
      ),
    )
    expect(badProto.status).toBe(400)
    expect(((await badProto.json()) as { error: { code: number } }).error.code).toBe(-32600)

    const initBadProtoHeader = await handler(
      mcpPost(
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
        { 'mcp-protocol-version': '2024-11-05' },
      ),
    )
    expect(initBadProtoHeader.status).toBe(200)

    // 2. Invalid id -> 400 -32600; invalid params / arguments -> 400 -32602
    for (const badId of [{}, [], true]) {
      const r = await handler(mcpPost({ jsonrpc: '2.0', id: badId, method: 'ping' }))
      expect(r.status).toBe(400)
      expect(((await r.json()) as { error: { code: number } }).error.code).toBe(-32600)
    }

    for (const badParams of [[], 'str', null, 42]) {
      const r = await handler(mcpPost({ jsonrpc: '2.0', id: 1, method: 'ping', params: badParams }))
      expect(r.status).toBe(400)
      expect(((await r.json()) as { error: { code: number } }).error.code).toBe(-32602)
    }

    for (const badArgs of [[], 'str', null, 123]) {
      const r = await handler(
        mcpPost({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'ping_public', arguments: badArgs },
        }),
      )
      expect(r.status).toBe(400)
      expect(((await r.json()) as { error: { code: number } }).error.code).toBe(-32602)
    }

    // 3. Client JSON-RPC responses & any notification without id -> 202 Accepted (empty body)
    const clientResOk = await handler(mcpPost({ jsonrpc: '2.0', id: 9, result: { accepted: true } }))
    expect(clientResOk.status).toBe(202)
    expect(await clientResOk.text()).toBe('')

    const clientResErr = await handler(
      mcpPost({ jsonrpc: '2.0', id: 10, error: { code: -32000, message: 'client fail' } }),
    )
    expect(clientResErr.status).toBe(202)
    expect(await clientResErr.text()).toBe('')

    const genericNotif = await handler(mcpPost({ jsonrpc: '2.0', method: 'custom/notify' }))
    expect(genericNotif.status).toBe(202)
    expect(await genericNotif.text()).toBe('')

    // 4. Auth edge cases: non-Bearer Authorization never falls through to X-API-Key and returns 401
    const mixedHeadersReq = mcpPost(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ping_public', arguments: {} } },
      { authorization: 'Basic dXNlcjpwYXNz', 'x-api-key': 'ak_pro_987654' },
    )
    expect(extractMcpApiKey(mixedHeadersReq)).toBeNull()
    const mixedAuthRes = await handler(mixedHeadersReq)
    expect(mixedAuthRes.status).toBe(401)
    expect(((await mixedAuthRes.json()) as { error_code: string }).error_code).toBe('invalid_api_key')

    // 5. isPro: false explicitly overrides plan: 'pro'
    const isProOverrideHandler = createMcpServerHandler({
      name: 'pro-override-mcp',
      version: '1.0.0',
      tools: [
        {
          name: 'pro_only',
          description: 'Pro tool',
          access: 'pro',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ ok: true }),
        },
      ],
      authenticate: async () => ({
        status: 'authenticated',
        userId: 'u_suspended_pro',
        plan: 'pro',
        isPro: false,
      }),
    })
    const deniedPro = await isProOverrideHandler(
      mcpPost(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pro_only', arguments: {} } },
        { authorization: 'Bearer tok_suspended' },
      ),
    )
    const deniedProBody = (await deniedPro.json()) as {
      result: { isError: boolean; structuredContent: { error_code: string } }
    }
    expect(deniedProBody.result.isError).toBe(true)
    expect(deniedProBody.result.structuredContent.error_code).toBe('pro_required')

    // 6. Default GET discovery endpoint uses full origin+pathname and reflects resources/prompts capabilities
    const richHandler = createMcpServerHandler({
      name: 'rich-mcp',
      version: '1.0.0',
      tools: [],
      resources: [{ uri: 'docs://readme', name: 'Readme' }],
      prompts: [{ name: 'summarize', description: 'Summarize' }],
    })
    const getCardRes = await richHandler(
      new Request('https://live.example.com/api/mcp?debug=1', { method: 'GET' }),
    )
    expect(getCardRes.status).toBe(200)
    const cardJson = (await getCardRes.json()) as {
      transport: { endpoint: string }
      remotes: Array<{ url: string }>
      capabilities: Record<string, unknown>
    }
    expect(cardJson.transport.endpoint).toBe('https://live.example.com/api/mcp')
    expect(cardJson.remotes[0]!.url).toBe('https://live.example.com/api/mcp')
    expect(cardJson.capabilities).toMatchObject({
      tools: { listChanged: false },
      resources: { listChanged: false },
      prompts: { listChanged: false },
    })
  })
})

describe('@aisaaskit/kit/tracking & analytics — first-class mcp & chrome_extension channels', () => {
  it('recognizes mcp and chrome_extension as first-class attribution channels across UTM, headers, path, and server events', () => {
    expect(FIRST_CLASS_ATTRIBUTION_CHANNELS).toContain('mcp')
    expect(FIRST_CLASS_ATTRIBUTION_CHANNELS).toContain('chrome_extension')
    expect(normalizeAttributionChannel('mcp-server')).toBe('mcp')
    expect(normalizeAttributionChannel('cws')).toBe('chrome_extension')

    expect(resolveAttributionChannel({ utmSource: 'mcp' })).toBe('mcp')
    expect(resolveAttributionChannel({ utmSource: 'chrome_extension' })).toBe('chrome_extension')
    expect(
      resolveAttributionChannel({ origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' }),
    ).toBe('chrome_extension')
    expect(resolveAttributionChannel({ clientHeader: 'extension/1.0.0' })).toBe('chrome_extension')
    expect(resolveAttributionChannel({ path: '/api/mcp' })).toBe('mcp')
    expect(resolveAttributionChannel({ eventName: 'mcp_tool_call' })).toBe('mcp')
    expect(resolveAttributionChannel({ eventName: 'extension_usage' })).toBe('chrome_extension')
    expect(
      resolveAttributionChannel({ referrer: 'https://chromewebstore.google.com/detail/demo/abc' }),
    ).toBe('chrome_extension')
  })

  it('stamps canonical mcp / chrome_extension channels in handleCollectEvents, createAnalyticsIngestHandler, and recordServerEvent', async () => {
    const forwarded: FirstPartyEvent[] = []
    const config: TrackingConfig = {
      projectId: 'demo-app',
      events: {
        page_view: { source: 'client', properties: z.object({}).passthrough() },
        extension_usage: { source: 'both', properties: z.object({}).passthrough() },
      },
    }
    const env: TrackingEnvBindings = {
      ENVIRONMENT: 'production',
      AISAAS_PROJECT_ID: 'demo-app',
      AISAAS_DASHBOARD_TOKEN: 'tok_1',
      DASHBOARD: {
        async fetch(_input, init) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
          forwarded.push(...body.events)
          return Response.json({ accepted: body.events.length })
        },
      },
    }
    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) }

    await handleCollectEvents(
      new Request('https://demo.example.com/e', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
          'x-aisaas-client': 'extension/0.1.0',
        },
        body: JSON.stringify({
          event_id: 'ext1',
          event_name: 'extension_usage',
          visitor_id: 'v_ext_1',
          path: '/sidepanel',
        }),
      }),
      env,
      config,
      ctx,
    )
    await Promise.all(pending)
    expect(forwarded[0]).toMatchObject({
      utm_source: 'chrome_extension',
      props: { channel: 'chrome_extension' },
    })

    // Server-side MCP & extension events via recordServerEvent
    const tracking = defineTracking({
      events: {
        mcp_tool_call: {
          source: 'server',
          passive: false,
          properties: z.object({ tool: z.string() }),
          destinations: ['first_party'],
        },
        extension_scan: {
          source: 'both',
          passive: false,
          properties: z.object({ ok: z.boolean() }),
          destinations: ['first_party'],
        },
      },
    })
    const { serverWhitelist } = tracking.compileArtifacts()
    const written: FirstPartyEvent[] = []
    const mcpRec = await recordServerEvent({
      whitelist: serverWhitelist,
      projectId: 'demo-app',
      env: 'production',
      eventName: 'mcp_tool_call',
      actorKey: 'mcp_key:ak_12345',
      path: '/api/mcp',
      props: { tool: 'scan' },
      sink: (ev) => void written.push(ev),
    })
    expect(mcpRec.ok).toBe(true)
    expect(written[0]).toMatchObject({
      utm_source: 'mcp',
      props: { tool: 'scan', channel: 'mcp' },
    })

    // Analytics ingest handler preserves chrome_extension channel
    const ingested: FirstPartyEvent[] = []
    const ingest = createAnalyticsIngestHandler({
      whitelist: serverWhitelist,
      env: 'production',
      onAccept: (evts) => void ingested.push(...evts),
    })
    const ingestRes = await ingest(
      new Request('https://demo.example.com/e', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aisaas-client': 'extension/0.2.0',
        },
        body: JSON.stringify({
          event_id: 'e_ing_1',
          project_id: 'demo-app',
          env: 'production',
          event_name: 'extension_scan',
          occurred_at: '2026-12-24T00:00:00.000Z',
          actor_key: 'anon:v_1',
          visitor_id: 'v_1',
          path: '/sidepanel',
          props: { ok: true },
        }),
      }),
    )
    expect(ingestRes.status).toBe(200)
    expect(ingested[0]).toMatchObject({
      utm_source: 'chrome_extension',
      props: { ok: true, channel: 'chrome_extension' },
    })
  })

  it('prevents substring domain misclassifications in classifyReferrerUrl and enforces internal/QA precedence & empty-string handling', async () => {
    // Substring traps MUST resolve to 'referral', never 'social' / 'organic_search' / 'ai_referral'
    for (const ref of [
      'https://www.dropbox.com/s/abc',
      'https://www.netflix.com/title/123',
      'https://www.wix.com/website',
      'https://docs.google.com/document/d/1',
      'https://drive.google.com/file/d/1',
      'https://evil-claude.ai/chat',
      'https://notopenai.com/blog',
    ]) {
      expect(resolveAttributionChannel({ referrer: ref })).toBe('referral')
    }

    // Legitimate exact & subdomain matches still work
    expect(resolveAttributionChannel({ referrer: 'https://x.com/handle' })).toBe('social')
    expect(resolveAttributionChannel({ referrer: 'https://mobile.x.com/handle' })).toBe('social')
    expect(resolveAttributionChannel({ referrer: 'https://www.google.com/search?q=test' })).toBe('organic_search')
    expect(resolveAttributionChannel({ referrer: 'https://m.google.co.uk/search?q=test' })).toBe('organic_search')
    expect(resolveAttributionChannel({ referrer: 'https://claude.ai/chat' })).toBe('ai_referral')
    expect(resolveAttributionChannel({ referrer: 'https://app.claude.ai/chat' })).toBe('ai_referral')

    // QA UTM sources win BEFORE Origin / X-AISaaS-Client / explicit channel
    for (const qaUtm of ['qa', 'internal', 'playwright', 'patrol', 'synthetic']) {
      expect(
        resolveAttributionChannel({
          channel: 'mcp',
          origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
          clientHeader: 'extension/1.0.0',
          utmSource: qaUtm,
        }),
      ).toBe('internal')

      const cls = classifyTraffic(new Request('https://demo.example.com/e'), {
        visitor_id: 'v_human_1',
        utm_source: qaUtm,
      })
      expect(cls.is_internal).toBe(true)
      expect(cls.traffic).toBe('internal')
    }

    // Empty string "" treated as unset; ext_ narrowed to extension_/chrome_extension_; aliases delegated
    expect(
      resolveAttributionChannel({
        channel: '',
        utmSource: '',
        origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
        props: { channel: '', utm_source: '' },
      }),
    ).toBe('chrome_extension')
    expect(resolveAttributionChannel({ utmSource: 'model_context_protocol' })).toBe('mcp')
    expect(resolveAttributionChannel({ utmSource: 'browser-extension' })).toBe('chrome_extension')
    expect(resolveAttributionChannel({ eventName: 'ext_link_click' })).toBe('direct')

    // isInternal ALWAYS wins in handleCollectEvents, createAnalyticsIngestHandler, and recordServerEvent
    const tracking = defineTracking({
      events: {
        page_view: {
          source: 'both',
          passive: true,
          properties: z.object({ channel: z.string().optional() }).passthrough(),
          destinations: ['first_party'],
        },
      },
    })
    const { serverWhitelist } = tracking.compileArtifacts()

    const srvWritten: FirstPartyEvent[] = []
    await recordServerEvent({
      whitelist: serverWhitelist,
      projectId: 'demo-app',
      env: 'production',
      eventName: 'page_view',
      actorKey: 'user:1',
      channel: 'mcp',
      isInternal: true,
      props: { channel: 'mcp' },
      sink: (ev) => void srvWritten.push(ev),
    })
    expect(srvWritten[0]).toMatchObject({
      is_internal: true,
      traffic: 'internal',
      props: { channel: 'internal' },
    })

    const forwarded: FirstPartyEvent[] = []
    const pending: Promise<unknown>[] = []
    await handleCollectEvents(
      new Request('https://demo.example.com/e', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
          'x-aisaas-client': 'extension/0.1.0',
        },
        body: JSON.stringify({
          event_id: 'qa_ext_1',
          event_name: 'page_view',
          visitor_id: 'v_1',
          channel: 'chrome_extension',
          utm_source: 'playwright',
          props: { channel: 'chrome_extension' },
        }),
      }),
      {
        ENVIRONMENT: 'production',
        AISAAS_PROJECT_ID: 'demo-app',
        AISAAS_DASHBOARD_TOKEN: 'tok_1',
        DASHBOARD: {
          async fetch(_in, init) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
            forwarded.push(...body.events)
            return Response.json({ accepted: body.events.length })
          },
        },
      },
      {
        projectId: 'demo-app',
        events: { page_view: { source: 'both', properties: z.object({}).passthrough() } },
      },
      { waitUntil: (p) => void pending.push(p) },
    )
    await Promise.all(pending)
    expect(forwarded[0]).toMatchObject({
      is_internal: true,
      traffic: 'internal',
      props: { channel: 'internal' },
    })

    // Empty string utm_source and props.channel get filled with chrome_extension
    const ingestedEmpty: FirstPartyEvent[] = []
    const ingest = createAnalyticsIngestHandler({
      whitelist: serverWhitelist,
      env: 'production',
      onAccept: (evts) => void ingestedEmpty.push(...evts),
    })
    await ingest(
      new Request('https://demo.example.com/e', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aisaas-client': 'extension/1.0.0',
        },
        body: JSON.stringify({
          event_id: 'empty_1',
          project_id: 'demo-app',
          env: 'production',
          event_name: 'page_view',
          occurred_at: '2026-12-24T00:00:00.000Z',
          actor_key: 'anon:v_1',
          visitor_id: 'v_1',
          path: '/sidepanel',
          utm_source: '',
          props: { channel: '' },
        }),
      }),
    )
    expect(ingestedEmpty[0]).toMatchObject({
      utm_source: 'chrome_extension',
      props: { channel: 'chrome_extension' },
    })
  })
})

describe('@aisaaskit/kit/http — strict Chrome Extension Origin Guard', () => {
  const prodId = 'abcdefghijklmnopabcdefghijklmnop'
  const devId = 'ponmlkjihgfedcbaponmlkjihgfedcba'
  const otherId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

  it('validates explicit 32-char Chrome extension IDs and unconditionally rejects wildcards', () => {
    expect(parseChromeExtensionId(prodId)).toBe(prodId)
    expect(parseChromeExtensionId(`chrome-extension://${prodId}`)).toBe(prodId)
    expect(parseChromeExtensionId('*')).toBeNull()
    expect(parseChromeExtensionId('chrome-extension://*')).toBeNull()
    expect(parseChromeExtensionId(`chrome-extension://${prodId}/extra`)).toBeNull()
    expect(parseChromeExtensionId('shortid')).toBeNull()

    // Production guard: allows prodId, blocks devId, rejects wildcards
    const prodGuard = createExtensionOriginGuard({
      allowedExtensionIds: [prodId, '*', 'chrome-extension://*'],
      devExtensionIds: [devId],
      env: 'production',
    })
    expect(prodGuard.rejectedEntries).toEqual(['*', 'chrome-extension://*'])
    expect(prodGuard.isAllowedOrigin(`chrome-extension://${prodId}`)).toBe(true)
    expect(prodGuard.isAllowedOrigin(`chrome-extension://${devId}`)).toBe(false)
    expect(prodGuard.checkOrigin(`chrome-extension://${devId}`).reason).toBe(
      'dev_extension_id_blocked_in_production',
    )
    expect(prodGuard.isAllowedOrigin(`chrome-extension://${otherId}`)).toBe(false)
    expect(prodGuard.isAllowedOrigin('chrome-extension://*')).toBe(false)
    expect(prodGuard.isAllowedOrigin('https://evil.example.com')).toBe(false)

    // CORS headers echo exact allowed origin and never emit '*'
    expect(prodGuard.corsHeaders(`chrome-extension://${prodId}`)).toMatchObject({
      'Access-Control-Allow-Origin': `chrome-extension://${prodId}`,
      Vary: 'Origin',
    })
    expect(prodGuard.corsHeaders(`chrome-extension://${otherId}`)).toEqual({ Vary: 'Origin' })

    // Local/sandbox guard allows devExtensionIds while still rejecting wildcards & unknown IDs
    const localGuard = createExtensionOriginGuard({
      allowedExtensionIds: [prodId],
      devExtensionIds: [devId, 'chrome-extension://*'],
      env: 'local',
    })
    expect(localGuard.isAllowedOrigin(`chrome-extension://${prodId}`)).toBe(true)
    expect(localGuard.isAllowedOrigin(`chrome-extension://${devId}`)).toBe(true)
    expect(localGuard.isAllowedOrigin(`chrome-extension://${otherId}`)).toBe(false)
    expect(localGuard.isAllowedOrigin('chrome-extension://*')).toBe(false)

    // Standalone helper
    expect(
      isAllowedExtensionOrigin(`chrome-extension://${prodId}`, {
        allowedExtensionIds: [prodId],
      }),
    ).toBe(true)
    expect(
      isAllowedExtensionOrigin(`chrome-extension://${devId}`, {
        allowedExtensionIds: [prodId],
        devExtensionIds: [devId],
      }),
    ).toBe(false)
  })
})
