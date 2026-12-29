import { describe, expect, it } from 'vitest'
import {
  createMcpRegistryAuthResponse,
  mountHonoMcpEndpoints,
  type HonoContextLike,
  type McpVerificationEnv,
} from '../mcp-server.js'

const SAMPLE_PUB_KEY_B64 = Buffer.alloc(32, 7).toString('base64')

describe('TK-e285195e5c74: mountHonoMcpEndpoints & createMcpRegistryAuthResponse', () => {
  it('createMcpRegistryAuthResponse returns 200 when configured, 404 when missing, 500 when invalid', async () => {
    const missing = createMcpRegistryAuthResponse({})
    expect(missing.status).toBe(404)
    expect(await missing.text()).toContain('MCP_REGISTRY_PUBLIC_KEY')

    const ok = createMcpRegistryAuthResponse({ MCP_REGISTRY_PUBLIC_KEY: SAMPLE_PUB_KEY_B64 })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toContain('text/plain')
    expect(ok.headers.get('cache-control')).toBe('public, max-age=300')
    expect(ok.headers.get('access-control-allow-origin')).toBe('*')
    expect(await ok.text()).toBe(`v=MCPv1; k=ed25519; p=${SAMPLE_PUB_KEY_B64}`)

    const customEnvKey = createMcpRegistryAuthResponse(
      { CUSTOM_MCP_KEY: `v=MCPv1; k=ed25519; p=${SAMPLE_PUB_KEY_B64}` },
      { envKey: 'CUSTOM_MCP_KEY' },
    )
    expect(customEnvKey.status).toBe(200)
    expect(await customEnvKey.text()).toBe(`v=MCPv1; k=ed25519; p=${SAMPLE_PUB_KEY_B64}`)

    const invalid = createMcpRegistryAuthResponse({ MCP_REGISTRY_PUBLIC_KEY: 'not valid base64!!' })
    expect(invalid.status).toBe(500)
  })

  it('mountHonoMcpEndpoints mounts /mcp, /mcp/, /.well-known/mcp/server-card.json, and /.well-known/mcp-registry-auth', async () => {
    const allRoutes = new Map<
      string,
      (c: HonoContextLike<McpVerificationEnv>) => Response | Promise<Response>
    >()
    const getRoutes = new Map<
      string,
      (c: HonoContextLike<McpVerificationEnv>) => Response | Promise<Response>
    >()

    const mounted = mountHonoMcpEndpoints(
      {
        all(path, handler) {
          allRoutes.set(path, handler)
        },
        get(path, handler) {
          getRoutes.set(path, handler)
        },
      },
      {
        name: 'app.aisaaskit/docs',
        version: '0.3.35',
        title: 'AISaaS Kit Docs MCP',
        description: 'Search AISaaS Kit docs and generate Workers setup scripts.',
        websiteUrl: 'https://aisaaskit.app',
        tools: [
          {
            name: 'search_docs',
            description: 'Search docs',
            inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
            execute: async () => ({ hits: [] }),
          },
        ],
      },
    )

    expect(mounted.mcpPath).toBe('/mcp')
    expect(mounted.serverCardPath).toBe('/.well-known/mcp/server-card.json')
    expect(mounted.registryAuthPath).toBe('/.well-known/mcp-registry-auth')
    expect([...allRoutes.keys()].sort()).toEqual(['/mcp', '/mcp/'])
    expect([...getRoutes.keys()].sort()).toEqual([
      '/.well-known/mcp-registry-auth',
      '/.well-known/mcp/server-card.json',
    ])

    // 1. JSON-RPC initialize on /mcp
    const initRes = await allRoutes.get('/mcp')!({
      req: {
        raw: new Request('https://aisaaskit.app/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } },
          }),
        }),
      },
      env: {},
    })
    expect(initRes.status).toBe(200)
    const initBody = (await initRes.json()) as { result: { serverInfo: { name: string } } }
    expect(initBody.result.serverInfo.name).toBe('app.aisaaskit/docs')

    // 2. /.well-known/mcp/server-card.json derives endpoint from request origin
    const cardRes = await getRoutes.get('/.well-known/mcp/server-card.json')!({
      req: { raw: new Request('https://aisaaskit.app/.well-known/mcp/server-card.json') },
      env: {},
    })
    expect(cardRes.status).toBe(200)
    const card = (await cardRes.json()) as {
      name: string
      version: string
      remotes: Array<{ type: string; url: string }>
      tools: Array<{ name: string }>
    }
    expect(card.name).toBe('app.aisaaskit/docs')
    expect(card.version).toBe('0.3.35')
    expect(card.remotes).toEqual([{ type: 'streamable-http', url: 'https://aisaaskit.app/mcp' }])
    expect(card.tools.map((t) => t.name)).toEqual(['search_docs'])

    // 3. /.well-known/mcp-registry-auth returns 404 when env key absent and 200 when configured
    const authMissingRes = await getRoutes.get('/.well-known/mcp-registry-auth')!({
      req: { raw: new Request('https://aisaaskit.app/.well-known/mcp-registry-auth') },
      env: {},
    })
    expect(authMissingRes.status).toBe(404)

    const authOkRes = await getRoutes.get('/.well-known/mcp-registry-auth')!({
      req: { raw: new Request('https://aisaaskit.app/.well-known/mcp-registry-auth') },
      env: { MCP_REGISTRY_PUBLIC_KEY: SAMPLE_PUB_KEY_B64 },
    })
    expect(authOkRes.status).toBe(200)
    expect(await authOkRes.text()).toBe(`v=MCPv1; k=ed25519; p=${SAMPLE_PUB_KEY_B64}`)
  })

  it('supports custom mcpPath, custom registryAuthEnvKey, and optional verification routes', async () => {
    const allRoutes = new Map<string, unknown>()
    const getRoutes = new Map<
      string,
      (c: HonoContextLike<Record<string, unknown>>) => Response | Promise<Response>
    >()

    mountHonoMcpEndpoints<Record<string, unknown>>(
      {
        all(path, handler) {
          allRoutes.set(path, handler)
        },
        get(path, handler) {
          getRoutes.set(path, handler)
        },
      },
      {
        name: 'com.listvaro/tools',
        version: '1.2.0',
        tools: [],
      },
      {
        mcpPath: '/api/mcp',
        mountTrailingSlash: false,
        registryAuthEnvKey: 'MY_REGISTRY_PUB_KEY',
        mountVerificationRoutes: true,
      },
    )

    expect([...allRoutes.keys()]).toEqual(['/api/mcp'])
    expect([...getRoutes.keys()].sort()).toEqual([
      '/.well-known/glama.json',
      '/.well-known/mcp-registry-auth',
      '/.well-known/mcp/server-card.json',
      '/.well-known/mcptry-verify.txt',
      '/api/mcp/.well-known/glama.json',
    ])

    const authRes = await getRoutes.get('/.well-known/mcp-registry-auth')!({
      req: { raw: new Request('https://listvaro.com/.well-known/mcp-registry-auth') },
      env: { MY_REGISTRY_PUB_KEY: SAMPLE_PUB_KEY_B64 },
    })
    expect(authRes.status).toBe(200)
    expect(await authRes.text()).toBe(`v=MCPv1; k=ed25519; p=${SAMPLE_PUB_KEY_B64}`)
  })

  it('preserves mcpPath "/" and advertises resources/prompts capabilities in server-card.json', async () => {
    const allRoutes = new Map<string, unknown>()
    const getRoutes = new Map<
      string,
      (c: HonoContextLike<McpVerificationEnv>) => Response | Promise<Response>
    >()

    const mounted = mountHonoMcpEndpoints(
      {
        all(path, handler) {
          allRoutes.set(path, handler)
        },
        get(path, handler) {
          getRoutes.set(path, handler)
        },
      },
      {
        name: 'com.acme/root',
        version: '1.0.0',
        resources: [{ uri: 'res://one', name: 'One' }],
        prompts: [{ name: 'p1', description: 'Prompt 1' }],
        tools: [],
      },
      {
        mcpPath: '/',
      },
    )

    expect(mounted.mcpPath).toBe('/')
    expect([...allRoutes.keys()]).toEqual(['/'])

    const cardRes = await getRoutes.get('/.well-known/mcp/server-card.json')!({
      req: { raw: new Request('https://acme.example.com/.well-known/mcp/server-card.json') },
      env: {},
    })
    const card = (await cardRes.json()) as {
      transport: { endpoint: string }
      capabilities: { resources?: unknown; prompts?: unknown }
    }
    expect(card.transport.endpoint).toBe('https://acme.example.com/')
    expect(card.capabilities.resources).toEqual({ listChanged: false })
    expect(card.capabilities.prompts).toEqual({ listChanged: false })
  })
})
