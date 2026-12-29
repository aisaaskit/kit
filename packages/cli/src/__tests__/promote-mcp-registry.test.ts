import { generateKeyPairSync, verify as cryptoVerify } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  buildMcpRegistryServerJson,
  deriveEd25519PublicKeyBase64,
  domainToReverseDns,
  MCP_REGISTRY_SERVER_SCHEMA_2025_12_11,
  parseEd25519PrivateKey,
  runCli,
  runPromoteMcpRegistry,
  validateMcpRegistryServerJson,
  type PromoteAppContext,
} from '../index.js'

const SAMPLE_APP: PromoteAppContext = {
  app_id: 'aisaaskit-site',
  name: 'AISaaS Kit',
  domain: 'aisaaskit.app',
  base_url: 'https://aisaaskit.app',
  site_type: 'tool',
  tagline: 'Search AISaaS Kit docs, npm packages & 14 skills, and generate Cloudflare Workers setup scripts.',
  summary: 'AISaaS Kit documentation and Cloudflare Workers scaffolder MCP server.',
  key_routes: ['/', '/mcp'],
  og_image_url: 'https://aisaaskit.app/og-image.png',
  pricing_url: null,
  has_free_tier: true,
  has_mcp: true,
}

describe('TK-e285195e5c74: growth promote mcp-registry', () => {
  it('exposes growth.promote.mcp-registry in progressive CLI schema', async () => {
    const res = await runCli(['schema', 'growth promote mcp-registry', '--compact', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      data: { command: { id: string; path: string[]; supports: { dryRun: boolean } } }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.data.command.id).toBe('growth.promote.mcp-registry')
    expect(parsed.data.command.path).toEqual(['growth', 'promote', 'mcp-registry'])
    expect(parsed.data.command.supports.dryRun).toBe(true)
  })

  it('generates and validates 2025-12-11 server.json with <=100 char description and reverse-DNS slug', () => {
    expect(domainToReverseDns('https://www.aisaaskit.app/mcp')).toBe('app.aisaaskit')
    expect(domainToReverseDns('listvaro.com')).toBe('com.listvaro')

    const manifest = buildMcpRegistryServerJson({
      app: SAMPLE_APP,
      explicitName: 'app.aisaaskit/docs',
      explicitVersion: '0.3.33',
      explicitRepositoryUrl: 'https://github.com/aisaaskit/kit',
    })
    expect(manifest.$schema).toBe(MCP_REGISTRY_SERVER_SCHEMA_2025_12_11)
    expect(manifest.name).toBe('app.aisaaskit/docs')
    expect(manifest.description.length).toBeLessThanOrEqual(100)
    expect(manifest.remotes).toEqual([
      { type: 'streamable-http', url: 'https://aisaaskit.app/mcp' },
    ])
    expect(manifest.repository).toEqual({
      url: 'https://github.com/aisaaskit/kit',
      source: 'github',
    })

    const valid = validateMcpRegistryServerJson(manifest, 'aisaaskit.app')
    expect(valid.valid).toBe(true)
    expect(valid.errors).toEqual([])

    // Rejects >100 char description
    const tooLong = validateMcpRegistryServerJson(
      { ...manifest, description: 'x'.repeat(101) },
      'aisaaskit.app',
    )
    expect(tooLong.valid).toBe(false)
    expect(tooLong.errors.some((e) => e.includes('100 characters'))).toBe(true)

    // Rejects non-reverse-DNS slug or domain mismatch
    const badSlug = validateMcpRegistryServerJson(
      { ...manifest, name: 'aisaaskit-mcp' },
      'aisaaskit.app',
    )
    expect(badSlug.valid).toBe(false)
    expect(badSlug.errors.some((e) => e.includes('reverse-DNS'))).toBe(true)

    const wrongDomain = validateMcpRegistryServerJson(
      { ...manifest, name: 'com.otherdomain/docs' },
      'aisaaskit.app',
    )
    expect(wrongDomain.valid).toBe(false)
    expect(wrongDomain.errors.some((e) => e.includes('app.aisaaskit/*'))).toBe(true)
  })

  it('parses Ed25519 private keys in PEM, 64-char hex seed, and base64 formats consistently', () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string
    const der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
    const rawSeed32 = der.subarray(der.length - 32)
    const hexSeed = rawSeed32.toString('hex')
    const b64Seed = rawSeed32.toString('base64')

    const pubFromPem = deriveEd25519PublicKeyBase64(parseEd25519PrivateKey(pem))
    const pubFromHex = deriveEd25519PublicKeyBase64(parseEd25519PrivateKey(hexSeed))
    const pubFromB64 = deriveEd25519PublicKeyBase64(parseEd25519PrivateKey(b64Seed))

    expect(pubFromHex).toBe(pubFromPem)
    expect(pubFromB64).toBe(pubFromPem)
    expect(Buffer.from(pubFromPem, 'base64').length).toBe(32)
  })

  it('runs --dry-run preflight without resolving private key or calling registry publish', async () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const pubB64 = deriveEd25519PublicKeyBase64(privateKey)
    let resolveCalled = false
    const calls: string[] = []

    const tmpDir = mkdtempSync(join(tmpdir(), 'mcp-reg-dry-'))
    try {
      writeFileSync(
        join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'aisaaskit-site', version: '0.3.35' }),
      )

      const result = await runPromoteMcpRegistry({
        app: SAMPLE_APP,
        projectDir: tmpDir,
        env: 'production',
        dryRun: true,
        writeServerJson: true,
        explicitName: 'app.aisaaskit/docs',
        resolvePrivateKey: async () => {
          resolveCalled = true
          throw new Error('should not be called in dry-run')
        },
        fetchImpl: async (input) => {
          const url = String(input)
          calls.push(url)
          if (url.endsWith('/.well-known/mcp/server-card.json')) {
            return new Response(
              JSON.stringify({
                name: 'app.aisaaskit/docs',
                version: '0.3.35',
                title: 'AISaaS Kit Documentation & Scaffolder MCP',
                remotes: [{ type: 'streamable-http', url: 'https://aisaaskit.app/mcp' }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          if (url.endsWith('/.well-known/mcp-registry-auth')) {
            return new Response(`v=MCPv1; k=ed25519; p=${pubB64}`, {
              status: 200,
              headers: { 'content-type': 'text/plain' },
            })
          }
          throw new Error(`Unexpected fetch in dry-run: ${url}`)
        },
      })

      expect(resolveCalled).toBe(false)
      expect(result.dry_run).toBe(true)
      expect(result.ready_to_publish).toBe(true)
      expect(result.published).toBe(false)
      expect(result.auth_endpoint.ok).toBe(true)
      expect(result.auth_endpoint.status).toBe(200)
      expect(result.wrote_server_json).toBe(false)
      expect(calls.every((u) => !u.includes('registry.modelcontextprotocol.io'))).toBe(true)

      expect(existsSync(join(tmpDir, 'server.json'))).toBe(false)
      expect(result.server_json.$schema).toBe(MCP_REGISTRY_SERVER_SCHEMA_2025_12_11)
      expect(result.server_json.name).toBe('app.aisaaskit/docs')
      expect(result.server_json.version).toBe('0.3.35')
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('executes full Ed25519 HTTP auth, publish, and live registry query verification', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const pubB64 = deriveEd25519PublicKeyBase64(privateKey)
    const der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
    const hexSeed = der.subarray(der.length - 32).toString('hex')

    let publishedPayload: Record<string, unknown> | null = null
    let authSignatureVerified = false

    const result = await runPromoteMcpRegistry({
      app: SAMPLE_APP,
      env: 'production',
      dryRun: false,
      explicitName: 'app.aisaaskit/docs',
      explicitVersion: '0.3.35',
      explicitRepositoryUrl: 'https://github.com/aisaaskit/kit',
      verifyRetryDelayMs: 0,
      resolvePrivateKey: async () => hexSeed,
      fetchImpl: async (input, init) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        if (url === 'https://aisaaskit.app/.well-known/mcp/server-card.json') {
          return new Response('', { status: 404 })
        }
        if (url === 'https://aisaaskit.app/.well-known/mcp-registry-auth') {
          return new Response(`v=MCPv1; k=ed25519; p=${pubB64}`, { status: 200 })
        }
        if (
          url === 'https://registry.modelcontextprotocol.io/v0.1/auth/http' &&
          method === 'POST'
        ) {
          const body = JSON.parse(String(init?.body)) as {
            domain: string
            timestamp: string
            signed_timestamp: string
          }
          expect(body.domain).toBe('aisaaskit.app')
          expect(body.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
          authSignatureVerified = cryptoVerify(
            null,
            Buffer.from(body.timestamp, 'utf8'),
            publicKey,
            Buffer.from(body.signed_timestamp, 'hex'),
          )
          return new Response(
            JSON.stringify({ registry_token: 'rbreg_live_token_123', expires_at: 1900000000 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (
          url === 'https://registry.modelcontextprotocol.io/v0.1/publish' &&
          method === 'POST'
        ) {
          const headers = init?.headers as Record<string, string>
          expect(headers.Authorization).toBe('Bearer rbreg_live_token_123')
          publishedPayload = JSON.parse(String(init?.body)) as Record<string, unknown>
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (
          url ===
            'https://registry.modelcontextprotocol.io/v0.1/servers?search=app.aisaaskit%2Fdocs' &&
          method === 'GET'
        ) {
          return new Response(
            JSON.stringify({
              servers: [
                {
                  server: { name: 'app.aisaaskit/docs', version: '0.3.35' },
                  _meta: {
                    'io.modelcontextprotocol.registry/official': {
                      status: 'active',
                      isLatest: true,
                      publishedAt: '2026-12-26T03:15:00Z',
                      updatedAt: '2026-12-26T03:15:00Z',
                    },
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`)
      },
    })

    expect(authSignatureVerified).toBe(true)
    expect(publishedPayload).not.toBeNull()
    expect(publishedPayload!.$schema).toBe(MCP_REGISTRY_SERVER_SCHEMA_2025_12_11)
    expect(result.published).toBe(true)
    expect(result.verified).toBe(true)
    expect(result.auth_endpoint.key_matches_private_key).toBe(true)
    expect(result.live_entry).toEqual({
      name: 'app.aisaaskit/docs',
      version: '0.3.35',
      status: 'active',
      is_latest: true,
      published_at: '2026-12-26T03:15:00Z',
      updated_at: '2026-12-26T03:15:00Z',
    })
  })

  it('rejects live publish when Vault private key does not match /.well-known/mcp-registry-auth public key', async () => {
    const keyA = generateKeyPairSync('ed25519')
    const keyB = generateKeyPairSync('ed25519')
    const pubAB64 = deriveEd25519PublicKeyBase64(keyA.privateKey)
    const pemB = keyB.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string

    await expect(
      runPromoteMcpRegistry({
        app: SAMPLE_APP,
        env: 'production',
        dryRun: false,
        explicitName: 'app.aisaaskit/docs',
        explicitVersion: '0.3.35',
        resolvePrivateKey: async () => pemB,
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.endsWith('/.well-known/mcp-registry-auth')) {
            return new Response(`v=MCPv1; k=ed25519; p=${pubAB64}`, { status: 200 })
          }
          return new Response('', { status: 404 })
        },
      }),
    ).rejects.toThrow(/does not match the public key/)
  })
})
