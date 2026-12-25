import { describe, expect, it } from 'vitest'
import {
  createGlamaManifestResponse,
  createMcptryVerifyResponse,
  mountMcpVerificationRoutes,
  renderGlamaManifest,
  renderMcptryVerify,
  type McpVerificationEnv,
} from '../mcp-server.js'

describe('TK-cb8ad2d0ad40: Glama claim schema & mcptry verify helpers', () => {
  it('renderGlamaManifest emits exact { claim, $schema } when claimToken is provided', () => {
    const manifest = renderGlamaManifest({
      claimToken: '  glama_claim_token_xyz  ',
      maintainers: ['ignored-legacy'],
      name: 'ignored-name',
    })
    expect(manifest).toEqual({
      claim: 'glama_claim_token_xyz',
      $schema: 'https://glama.ai/mcp/schemas/connector.json',
    })
    expect(Object.keys(manifest).sort()).toEqual(['$schema', 'claim'])
  })

  it('renderGlamaManifest preserves legacy maintainers format when claimToken is omitted', () => {
    const manifest = renderGlamaManifest({
      maintainers: ['maintainer'],
      name: 'legacy-mcp',
    })
    expect(manifest).toEqual({
      $schema: 'https://glama.ai/mcp/schemas/connector.json',
      maintainers: ['maintainer'],
      name: 'legacy-mcp',
    })
  })

  it('renderMcptryVerify normalizes raw or prefixed tokens and rejects invalid input', () => {
    expect(renderMcptryVerify('tok_12345')).toBe('mcptry-verify=tok_12345')
    expect(renderMcptryVerify('  mcptry-verify=tok_abc  ')).toBe('mcptry-verify=tok_abc')
    expect(() => renderMcptryVerify('   ')).toThrow()
    expect(() => renderMcptryVerify('tok with spaces')).toThrow()
    expect(() => renderMcptryVerify('mcptry-verify=')).toThrow()
  })

  it('mountMcpVerificationRoutes serves /.well-known/glama.json, <mcp>/.well-known/glama.json, and /.well-known/mcptry-verify.txt from env', async () => {
    const routes = new Map<string, (c: { req: { raw: Request }; env?: McpVerificationEnv }) => Response | Promise<Response>>()
    mountMcpVerificationRoutes(
      {
        get(path, handler) {
          routes.set(path, handler)
        },
      },
      { mcpPath: '/api/mcp' },
    )

    expect([...routes.keys()].sort()).toEqual([
      '/.well-known/glama.json',
      '/.well-known/mcptry-verify.txt',
      '/api/mcp/.well-known/glama.json',
    ])

    const env: McpVerificationEnv = {
      GLAMA_CLAIM_TOKEN: 'claim_live_999',
      MCPTRY_VERIFY_TOKEN: 'mcptry_live_888',
    }

    for (const path of ['/.well-known/glama.json', '/api/mcp/.well-known/glama.json']) {
      const res = await routes.get(path)!({
        req: { raw: new Request(`https://rankcraft.com${path}`) },
        env,
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('public, max-age=60')
      expect(await res.json()).toEqual({
        claim: 'claim_live_999',
        $schema: 'https://glama.ai/mcp/schemas/connector.json',
      })
    }

    const mcptryRes = await routes.get('/.well-known/mcptry-verify.txt')!({
      req: { raw: new Request('https://rankcraft.com/.well-known/mcptry-verify.txt') },
      env,
    })
    expect(mcptryRes.status).toBe(200)
    expect(mcptryRes.headers.get('content-type')).toContain('text/plain')
    expect(mcptryRes.headers.get('cache-control')).toBe('public, max-age=60')
    expect(await mcptryRes.text()).toBe('mcptry-verify=mcptry_live_888')

    // Missing tokens return 404 cleanly
    expect(createGlamaManifestResponse({}).status).toBe(404)
    expect(createMcptryVerifyResponse({}).status).toBe(404)
  })
})
