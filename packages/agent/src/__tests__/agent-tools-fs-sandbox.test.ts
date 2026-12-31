import { describe, expect, it } from 'vitest'
import { AisaasError } from '@aisaaskit/core'
import { createNodeSqliteAdapter, type NodeSqliteDatabaseLike } from '@aisaaskit/kit/adapters'
import type { ServiceBindingFetcher } from '@aisaaskit/kit/analytics'
import {
  createMcpAgentTools,
  createMcpHttpClient,
  type McpToolInfo,
} from '../mcp-client.js'
import {
  createCloudflareSandboxAdapter,
  createHttpSandboxAdapter,
  createSandboxTools,
  redactSandboxSecrets,
  type SandboxAdapter,
} from '../sandbox.js'
import {
  createCloudflareR2Storage,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
  type R2PutOptionsLike,
} from '@aisaaskit/kit/storage'
import {
  createMemoryWorkspaceFS,
  createR2WorkspaceFS,
  createSqlWorkspaceFS,
  createWorkspaceFsTools,
  normalizeWorkspacePath,
} from '../workspace-fs.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// ============================================================================
// Test Fixtures: Mock R2 Bucket, Node SQLite Adapter, and Mock Sandbox Daemon
// ============================================================================

function createMockR2Bucket(): R2BucketLike & { rawKeys(): string[] } {
  interface StoredEntry {
    bytes: Uint8Array
    etag: string
    uploaded: Date
    httpMetadata?: R2PutOptionsLike['httpMetadata']
    customMetadata?: Record<string, string>
  }

  const store = new Map<string, StoredEntry>()
  let seq = 0

  const toMeta = (key: string, entry: StoredEntry): R2ObjectLike => ({
    key,
    size: entry.bytes.byteLength,
    etag: entry.etag,
    uploaded: entry.uploaded,
    httpMetadata: entry.httpMetadata,
    customMetadata: entry.customMetadata,
  })

  return {
    rawKeys() {
      return [...store.keys()].sort()
    },
    async put(key, value, options) {
      let bytes: Uint8Array
      if (typeof value === 'string') {
        bytes = encoder.encode(value)
      } else if (value instanceof Uint8Array) {
        bytes = new Uint8Array(value)
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value)
      } else {
        bytes = new Uint8Array(0)
      }
      seq += 1
      const entry: StoredEntry = {
        bytes,
        etag: `etag-${seq}`,
        uploaded: new Date('2026-12-22T00:00:00Z'),
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      }
      store.set(key, entry)
      return toMeta(key, entry)
    },
    async get(key) {
      const entry = store.get(key)
      if (!entry) return null
      const obj: R2ObjectBodyLike = {
        ...toMeta(key, entry),
        async arrayBuffer() {
          const copy = new Uint8Array(entry.bytes.byteLength)
          copy.set(entry.bytes)
          return copy.buffer
        },
        async text() {
          return decoder.decode(entry.bytes)
        },
        async json<T = unknown>() {
          return JSON.parse(decoder.decode(entry.bytes)) as T
        },
      }
      return obj
    },
    async head(key) {
      const entry = store.get(key)
      return entry ? toMeta(key, entry) : null
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const k of list) store.delete(k)
    },
    async list(options) {
      const prefix = options?.prefix ?? ''
      const matched = [...store.keys()].filter((k) => k.startsWith(prefix)).sort()
      const start = options?.cursor ? Number.parseInt(options.cursor, 10) : 0
      const limit = options?.limit ?? 2 // small page size to exercise R2 cursor pagination!
      const slice = matched.slice(start, start + limit)
      const next = start + slice.length
      const truncated = next < matched.length
      return {
        objects: slice.map((k) => toMeta(k, store.get(k)!)),
        truncated,
        cursor: truncated ? String(next) : undefined,
      }
    },
  }
}

async function createInMemoryNodeSqlite(): Promise<{
  db: NodeSqliteDatabaseLike & { close(): void }
}> {
  const modName = 'node:sqlite'
  const mod = (await import(modName)) as {
    DatabaseSync: new (path: string) => NodeSqliteDatabaseLike & { close(): void }
  }
  return { db: new mod.DatabaseSync(':memory:') }
}

function createInMemorySandboxDaemon() {
  const containerFiles = new Map<string, { content: string; contentType: string; updatedAt: string }>()
  const execCalls: Array<{
    command: string
    cwd?: string
    env?: Record<string, string>
    stdin?: string
    headers: Record<string, string>
  }> = []
  let destroyed = false

  const handleRpc = async (urlStr: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(urlStr)
    const headersObj: Record<string, string> = {}
    new Headers(init?.headers).forEach((v, k) => {
      headersObj[k.toLowerCase()] = v
    })
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : {}
    const pathname = url.pathname.replace(/^\/sandboxes\/[^/]+/, '')

    if (pathname === '/exec') {
      execCalls.push({
        command: body.command,
        cwd: body.cwd,
        env: body.env,
        stdin: body.stdin,
        headers: headersObj,
      })

      // Simulated stdio MCP server inside the container
      if (String(body.command).includes('stdio-mcp-server')) {
        const rpcReq = JSON.parse(String(body.stdin ?? '').trim()) as {
          id: number
          method: string
          params?: Record<string, any>
        }
        if (rpcReq.method === 'initialize') {
          return Response.json({
            exitCode: 0,
            stdout: `booting stdio server...\n${JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'sandbox-stdio-git', version: '1.0.0' },
              },
            })}\n`,
            stderr: '',
            durationMs: 4,
            timedOut: false,
          })
        }
        if (rpcReq.method === 'tools/list') {
          return Response.json({
            exitCode: 0,
            stdout: `${JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id,
              result: {
                tools: [
                  {
                    name: 'git_status',
                    description: 'Check git status inside sandbox',
                    inputSchema: {
                      type: 'object',
                      properties: { short: { type: 'boolean' } },
                    },
                  },
                ],
              },
            })}\n`,
            stderr: '',
            durationMs: 3,
            timedOut: false,
          })
        }
        if (rpcReq.method === 'tools/call') {
          const shortFlag = Boolean(rpcReq.params?.arguments?.short)
          return Response.json({
            exitCode: 0,
            stdout: `${JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: shortFlag ? 'M src/app.ts' : 'On branch main\nmodified: src/app.ts',
                  },
                ],
              },
            })}\n`,
            stderr: '',
            durationMs: 5,
            timedOut: false,
          })
        }
      }

      if (body.command === 'noisy-command') {
        return Response.json({
          exitCode: 0,
          stdout: 'A'.repeat(500),
          stderr: 'E'.repeat(250),
          durationMs: 8,
          timedOut: false,
        })
      }

      return Response.json({
        exitCode: 0,
        stdout: `ran:${body.command}@${body.cwd}`,
        stderr: '',
        durationMs: 12,
        timedOut: false,
      })
    }

    if (pathname === '/files/write') {
      const updatedAt = '2026-12-22T04:00:00.000Z'
      containerFiles.set(body.path, {
        content: body.content,
        contentType: body.contentType ?? 'text/plain; charset=utf-8',
        updatedAt,
      })
      return Response.json({
        ok: true,
        size: encoder.encode(body.content).byteLength,
        updatedAt,
      })
    }

    if (pathname === '/files/read') {
      const entry = containerFiles.get(body.path)
      if (!entry) return new Response('Not found', { status: 404 })
      return Response.json({
        exists: true,
        content: entry.content,
        size: encoder.encode(entry.content).byteLength,
        contentType: entry.contentType,
        updatedAt: entry.updatedAt,
      })
    }

    if (pathname === '/files/stat') {
      const entry = containerFiles.get(body.path)
      if (!entry) return new Response('Not found', { status: 404 })
      return Response.json({
        exists: true,
        size: encoder.encode(entry.content).byteLength,
        contentType: entry.contentType,
        updatedAt: entry.updatedAt,
      })
    }

    if (pathname === '/files/list') {
      const prefix = String(body.path).replace(/\/+$/, '')
      const files = [...containerFiles.entries()]
        .filter(([k]) => k === prefix || k.startsWith(`${prefix}/`))
        .map(([k, v]) => ({
          path: k,
          size: encoder.encode(v.content).byteLength,
          contentType: v.contentType,
          updatedAt: v.updatedAt,
          type: 'file',
        }))
      return Response.json({ files })
    }

    if (pathname === '/files/delete') {
      const existed = containerFiles.delete(body.path)
      if (!existed) return new Response('Not found', { status: 404 })
      return Response.json({ deleted: true })
    }

    if (pathname === '/ports/expose') {
      const host = body.hostname ?? `${body.sandboxId}-${body.port}.preview.aisaas.dev`
      return Response.json({
        url: `https://${host}`,
        port: body.port,
      })
    }

    if (pathname === '/destroy') {
      destroyed = true
      containerFiles.clear()
      return Response.json({ ok: true })
    }

    return new Response('Unknown endpoint', { status: 404 })
  }

  return {
    containerFiles,
    execCalls,
    isDestroyed: () => destroyed,
    handleRpc,
  }
}

// ============================================================================
// 1. Workspace FS Tests
// ============================================================================

describe('@aisaaskit/kit/workspace-fs — normalizeWorkspacePath & multi-backend FS', () => {
  it('normalizes valid paths and strictly rejects .. traversal, null bytes, and leading host paths', () => {
    expect(normalizeWorkspacePath('src/index.ts')).toBe('src/index.ts')
    expect(normalizeWorkspacePath('./src//components/./Button.tsx')).toBe(
      'src/components/Button.tsx',
    )
    expect(normalizeWorkspacePath('/workspace/src/app.ts')).toBe('src/app.ts')
    expect(normalizeWorkspacePath('/workspace', { allowEmpty: true })).toBe('')
    expect(normalizeWorkspacePath('.', { allowEmpty: true })).toBe('')

    const forbiddenPaths = [
      '../secret.txt',
      'src/../../etc/passwd',
      '/workspace/../etc/passwd',
      'a/../b.ts',
      '..\\windows\\win.ini',
      'src/bad\0file.ts',
      '/etc/passwd',
      '/path/to/workspace/.ssh/id_rsa',
      '/workspace_evil/leak.txt',
      'C:\\Windows\\System32\\drivers\\etc\\hosts',
      '~/secrets.env',
      'file:///etc/passwd',
      '',
      '/workspace',
    ]

    for (const bad of forbiddenPaths) {
      expect(() => normalizeWorkspacePath(bad), `expected "${bad}" to be rejected`).toThrow(
        AisaasError,
      )
    }
  })

  it('supports R2WorkspaceFS over createCloudflareR2Storage with tenant isolation, nested/dot/unicode paths, and paginated list', async () => {
    const bucket = createMockR2Bucket()
    const storage = createCloudflareR2Storage(bucket)

    const tenantA = createR2WorkspaceFS({ storage, ownerId: 'tenant_alpha' })
    const tenantB = createR2WorkspaceFS({ storage, ownerId: 'tenant_beta' })

    await tenantA.write('README.md', '# Alpha Workspace')
    await tenantA.write('.gitignore', 'node_modules/\ndist/\n')
    await tenantA.write('src/components/Button.tsx', 'export const Button = () => null')
    await tenantA.write('src/utils/math..helpers.ts', 'export const add = (a: number, b: number) => a + b')
    await tenantA.write('src-extra/ignore.ts', 'export const extra = true')
    await tenantA.write('docs/架构指南.md', '零容器开销 R2 虚拟文件系统')

    await tenantB.write('README.md', '# Beta Isolated Workspace')

    // Verify all underlying R2 keys strictly use owners/<ownerId>/... prefix
    const keys = bucket.rawKeys()
    expect(keys.every((k) => k.startsWith('owners/tenant_alpha/') || k.startsWith('owners/tenant_beta/'))).toBe(
      true,
    )

    // Tenant isolation check
    expect((await tenantA.read('README.md')).content).toBe('# Alpha Workspace')
    expect((await tenantB.read('README.md')).content).toBe('# Beta Isolated Workspace')
    expect(await tenantB.stat('src/components/Button.tsx')).toBeNull()
    expect((await tenantB.list()).map((f) => f.path)).toEqual(['README.md'])

    // Directory listing check: 'src' must NOT collide with 'src-extra'
    const srcFiles = await tenantA.list('src')
    expect(srcFiles.map((f) => f.path)).toEqual([
      'src/components/Button.tsx',
      'src/utils/math..helpers.ts',
    ])

    // Full workspace listing across multiple R2 cursor pages (mock limit=2 -> 3 pages!)
    const allAlpha = await tenantA.list()
    expect(allAlpha.map((f) => f.path)).toEqual([
      '.gitignore',
      'README.md',
      'docs/架构指南.md',
      'src-extra/ignore.ts',
      'src/components/Button.tsx',
      'src/utils/math..helpers.ts',
    ])

    // Unicode content round-trip & delete
    expect((await tenantA.read('docs/架构指南.md')).content).toBe('零容器开销 R2 虚拟文件系统')
    expect(await tenantA.delete('src-extra/ignore.ts')).toBe(true)
    expect(await tenantA.delete('src-extra/ignore.ts')).toBe(false)
    expect(await tenantA.stat('src-extra/ignore.ts')).toBeNull()
  })

  it('supports SqlWorkspaceFS with createNodeSqliteAdapter, auto-migrated ensureSchema(), and multi-owner isolation', async () => {
    const { db } = await createInMemoryNodeSqlite()
    try {
      const adapter = createNodeSqliteAdapter(db)
      const fsOwner1 = createSqlWorkspaceFS({ db: adapter, ownerId: 'user_1' })
      const fsOwner2 = createSqlWorkspaceFS({ db: adapter, ownerId: 'user_2' })

      // Auto-migrates lazily without needing manual ensureSchema() first, and ensureSchema() is idempotent
      await fsOwner1.write('src/agent.ts', 'export const v = 1\nexport const mode = "edge"')
      await fsOwner1.ensureSchema()
      await fsOwner1.write('src_backup%/snapshot.json', '{"ok":true}')
      await fsOwner2.write('src/agent.ts', 'export const v = 999')

      const read1 = await fsOwner1.read('src/agent.ts')
      expect(read1.content).toBe('export const v = 1\nexport const mode = "edge"')
      expect(read1.totalLines).toBe(2)

      // Overwrite upsert
      await fsOwner1.write('src/agent.ts', 'export const v = 2')
      expect((await fsOwner1.read('src/agent.ts')).content).toBe('export const v = 2')
      expect((await fsOwner2.read('src/agent.ts')).content).toBe('export const v = 999')

      // Prefix query must NOT treat '%' or '_' as SQL LIKE wildcards
      const listedSrc = await fsOwner1.list('src')
      expect(listedSrc.map((f) => f.path)).toEqual(['src/agent.ts'])

      const listedWildcardDir = await fsOwner1.list('src_backup%')
      expect(listedWildcardDir.map((f) => f.path)).toEqual(['src_backup%/snapshot.json'])

      expect(await fsOwner1.delete('src/agent.ts')).toBe(true)
      expect(await fsOwner1.stat('src/agent.ts')).toBeNull()
      expect((await fsOwner2.stat('src/agent.ts'))?.size).toBeGreaterThan(0)
    } finally {
      db.close()
    }
  })

  it('supports fs_read line pagination (total_lines + truncated), fs_edit atomic multi-edit rollback, and readOnly/approval tool flags', async () => {
    const twentyLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}: const x${i + 1} = ${i + 1}`).join(
      '\n',
    )
    const fs = createMemoryWorkspaceFS({
      initialFiles: {
        'src/lines.ts': twentyLines,
        'src/config.ts': 'export const HOST = "localhost"\nexport const PORT = 3000\nexport const TLS = false',
      },
    })

    const readOnlyTools = createWorkspaceFsTools(fs, { readOnly: true })
    expect(readOnlyTools.map((t) => t.name)).toEqual(['fs_read', 'fs_list', 'fs_stat'])

    const fullTools = createWorkspaceFsTools(fs, { requireWriteApproval: true })
    expect(fullTools.map((t) => t.name)).toEqual([
      'fs_read',
      'fs_list',
      'fs_stat',
      'fs_write',
      'fs_edit',
      'fs_delete',
    ])
    const toolMap = new Map(fullTools.map((t) => [t.name, t]))
    expect(toolMap.get('fs_read')?.requireApproval).toBe(false)
    expect(toolMap.get('fs_write')?.requireApproval).toBe(true)
    expect(toolMap.get('fs_edit')?.requireApproval).toBe(true)
    expect(toolMap.get('fs_delete')?.requireApproval).toBe(true)

    // fs_read page 1 (lines 1..5 of 20) -> truncated: true
    const page1 = (await toolMap.get('fs_read')!.execute({
      path: 'src/lines.ts',
      start_line: 1,
      end_line: 5,
    })) as Record<string, unknown>
    expect(page1.total_lines).toBe(20)
    expect(page1.start_line).toBe(1)
    expect(page1.end_line).toBe(5)
    expect(page1.truncated).toBe(true)
    expect(String(page1.content).split('\n')).toHaveLength(5)

    // fs_read final page (lines 16..20 of 20) -> truncated: false
    const finalPage = (await toolMap.get('fs_read')!.execute({
      path: 'src/lines.ts',
      start_line: 16,
      end_line: 20,
    })) as Record<string, unknown>
    expect(finalPage.total_lines).toBe(20)
    expect(finalPage.start_line).toBe(16)
    expect(finalPage.end_line).toBe(20)
    expect(finalPage.truncated).toBe(false)

    // fs_edit atomic multi-edit success
    const editRes = (await toolMap.get('fs_edit')!.execute({
      path: 'src/config.ts',
      edits: [
        { target: 'HOST = "localhost"', replacement: 'HOST = "edge.aisaas.dev"' },
        { target: 'TLS = false', replacement: 'TLS = true' },
      ],
    })) as Record<string, unknown>
    expect(editRes.ok).toBe(true)
    expect(editRes.applied_edits).toBe(2)

    const afterSuccess = (await fs.read('src/config.ts')).content
    expect(afterSuccess).toBe(
      'export const HOST = "edge.aisaas.dev"\nexport const PORT = 3000\nexport const TLS = true',
    )

    // fs_edit atomic rollback when second edit fails: first edit MUST NOT be persisted!
    await expect(
      toolMap.get('fs_edit')!.execute({
        path: 'src/config.ts',
        edits: [
          { target: 'PORT = 3000', replacement: 'PORT = 9999' },
          { target: 'NON_EXISTENT_KEY = 1', replacement: 'NON_EXISTENT_KEY = 2' },
        ],
      }),
    ).rejects.toThrow(AisaasError)

    expect((await fs.read('src/config.ts')).content).toBe(afterSuccess)

    // Overlapping edits are also atomically rejected without mutating the file
    await expect(
      fs.edit('src/config.ts', [
        { target: 'PORT = 3000\nexport const TLS', replacement: 'OVERLAP_A' },
        { target: 'export const TLS = true', replacement: 'OVERLAP_B' },
      ]),
    ).rejects.toThrow(AisaasError)
    expect((await fs.read('src/config.ts')).content).toBe(afterSuccess)

    // UTF-8 multi-byte safe maxBytes truncation (no U+FFFD replacement corruption)
    await fs.write('docs/utf8.txt', '你好世界🚀测试文本')
    const utf8Cut = await fs.read('docs/utf8.txt', { maxBytes: 8 })
    expect(utf8Cut.truncated).toBe(true)
    expect(utf8Cut.content).toBe('你好') // each CJK char is 3 UTF-8 bytes -> 6 <= 8, 3rd char would be 9
    expect(utf8Cut.content).not.toContain('\uFFFD')
  })
})

// ============================================================================
// 2. MCP Streamable HTTP Client & Lazy Discovery Bridge Tests
// ============================================================================

describe('@aisaaskit/kit/mcp-client — Streamable HTTP (JSON & SSE), Session ID, Timeout & Lazy Mode', () => {
  it('propagates Mcp-Session-Id across JSON and SSE responses and closes session via HTTP DELETE', async () => {
    const seenRequests: Array<{
      method: string
      sessionId: string | null
      rpcMethod?: string
    }> = []

    const mockFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers)
      const httpMethod = init?.method ?? 'GET'
      const sessionId = headers.get('mcp-session-id')

      if (httpMethod === 'DELETE') {
        seenRequests.push({ method: 'DELETE', sessionId })
        return new Response(null, { status: 204 })
      }

      const rpc = JSON.parse(String(init?.body)) as {
        id: number
        method: string
        params?: Record<string, unknown>
      }
      seenRequests.push({ method: httpMethod, sessionId, rpcMethod: rpc.method })

      if (rpc.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: 'docs-mcp', version: '2.1.0' },
            },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'Mcp-Session-Id': 'sess_edge_98765',
            },
          },
        )
      }

      if (rpc.method === 'tools/list') {
        // Respond via Streamable HTTP SSE (`text/event-stream`) with an interleaved progress event!
        const ssePayload = [
          ': keep-alive comment',
          '',
          'event: message',
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}',
          '',
          'event: message',
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                {
                  name: 'search_docs',
                  description: 'Search engineering docs',
                  inputSchema: {
                    type: 'object',
                    properties: { query: { type: 'string' } },
                    required: ['query'],
                  },
                },
              ],
            },
          })}`,
          '',
        ].join('\n')

        return new Response(ssePayload, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }

      if (rpc.method === 'tools/call') {
        const sseCallResult = [
          'event: message',
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: `Found docs for: ${(rpc.params as any)?.arguments?.query}` }],
            },
          })}`,
          '',
        ].join('\r\n')

        return new Response(sseCallResult, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }

      if (rpc.method === 'resources/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            resources: [{ uri: 'docs://architecture', name: 'Architecture Overview' }],
          },
        })
      }

      if (rpc.method === 'resources/read') {
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            contents: [{ uri: 'docs://architecture', text: 'Cloudflare Edge First' }],
          },
        })
      }

      return new Response('Unhandled RPC', { status: 500 })
    }

    const client = createMcpHttpClient({
      name: 'docs',
      url: 'https://mcp.example.com/rpc',
      headers: async () => ({ Authorization: 'Bearer tok_test' }),
      fetchImpl: mockFetch,
    })

    const initRes = await client.initialize()
    expect(initRes.sessionId).toBe('sess_edge_98765')
    expect(client.sessionId).toBe('sess_edge_98765')

    const tools = await client.listTools()
    expect(tools).toHaveLength(1)
    expect(tools[0].name).toBe('search_docs')

    const callRes = await client.callTool('search_docs', { query: 'R2 workspace' })
    expect(callRes.ok).toBe(true)
    expect(callRes.isError).toBe(false)
    expect(callRes.content[0].text).toBe('Found docs for: R2 workspace')

    const resources = await client.listResources()
    expect(resources[0].uri).toBe('docs://architecture')
    const contents = await client.readResource('docs://architecture')
    expect(contents[0].text).toBe('Cloudflare Edge First')

    await client.close()
    expect(client.sessionId).toBeNull()

    // Verify Mcp-Session-Id was null on initialize, then propagated on every call + DELETE close!
    expect(seenRequests).toEqual([
      { method: 'POST', sessionId: null, rpcMethod: 'initialize' },
      { method: 'POST', sessionId: 'sess_edge_98765', rpcMethod: 'tools/list' },
      { method: 'POST', sessionId: 'sess_edge_98765', rpcMethod: 'tools/call' },
      { method: 'POST', sessionId: 'sess_edge_98765', rpcMethod: 'resources/list' },
      { method: 'POST', sessionId: 'sess_edge_98765', rpcMethod: 'resources/read' },
      { method: 'DELETE', sessionId: 'sess_edge_98765' },
    ])
  })

  it('wraps upstream timeouts and HTTP 500 errors cleanly in callTool without crashing the agent loop', async () => {
    const slowClient = createMcpHttpClient({
      name: 'slow_mcp',
      url: 'https://slow.example.com/mcp',
      timeoutMs: 30,
      fetchImpl: async (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response('{}')), 2_000)
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new DOMException('The operation was aborted', 'AbortError'))
          })
        }),
    })

    const timeoutRes = await slowClient.callTool('heavy_query', { q: 'test' })
    expect(timeoutRes.ok).toBe(false)
    expect(timeoutRes.isError).toBe(true)
    expect(timeoutRes.error?.code).toBe('MCP_TIMEOUT')
    expect(timeoutRes.error?.retryable).toBe(true)

    const error500Client = createMcpHttpClient({
      name: 'broken_mcp',
      url: 'https://broken.example.com/mcp',
      fetchImpl: async () => new Response('Upstream gateway crash', { status: 503 }),
    })

    const httpErrRes = await error500Client.callTool('ping', {})
    expect(httpErrRes.ok).toBe(false)
    expect(httpErrRes.isError).toBe(true)
    expect(httpErrRes.error?.code).toBe('MCP_HTTP_ERROR')
    expect(httpErrRes.error?.status).toBe(503)
    expect(httpErrRes.error?.retryable).toBe(true)
  })

  it('switches between Direct Mode (<=20 tools) and Lazy Discovery Mode (>20 tools -> mcp_search_tools + mcp_call_tool)', async () => {
    const makeMockMcpServer = (serverName: string, count: number, prefix: string) =>
      createMcpHttpClient({
        name: serverName,
        url: `https://${serverName}.mcp.invalid/rpc`,
        fetchImpl: async (_url, init) => {
          const rpc = JSON.parse(String(init?.body)) as {
            id: number
            method: string
            params?: any
          }
          if (rpc.method === 'tools/list') {
            const tools: McpToolInfo[] = Array.from({ length: count }, (_, idx) => ({
              name: `${prefix}_tool_${idx + 1}`,
              description:
                idx === count - 1
                  ? `Special invoice refund action on ${serverName}`
                  : `Standard ${prefix} operation #${idx + 1}`,
              inputSchema: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                },
                required: ['id'],
              },
            }))
            return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { tools } })
          }
          if (rpc.method === 'tools/call') {
            return Response.json({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: `${serverName}:${rpc.params.name}(${JSON.stringify(rpc.params.arguments)})`,
                  },
                ],
              },
            })
          }
          return new Response('Not supported', { status: 400 })
        },
      })

    // 1. Direct Mode: 8 + 12 = 20 tools (<= default lazyThreshold 20)
    const crmClient = makeMockMcpServer('crm', 8, 'contact')
    const billingClient = makeMockMcpServer('billing', 12, 'invoice')

    const directTools = await createMcpAgentTools([crmClient, billingClient], {
      requireApprovalFor: ['billing__invoice_tool_12'],
    })
    expect(directTools).toHaveLength(20)
    expect(directTools[0].name).toBe('crm__contact_tool_1')

    const gatedDirect = directTools.find((t) => t.name === 'billing__invoice_tool_12')!
    expect(gatedDirect.requireApproval).toBe(true)
    const directExec = (await gatedDirect.execute({ id: 'inv_42' })) as any
    expect(directExec.ok).toBe(true)
    expect(directExec.content[0].text).toBe('billing:invoice_tool_12({"id":"inv_42"})')

    // 2. Lazy Discovery Mode: 8 + 12 + 5 = 25 tools (> default lazyThreshold 20)
    const analyticsClient = makeMockMcpServer('analytics', 5, 'funnel')
    const lazyTools = await createMcpAgentTools([crmClient, billingClient, analyticsClient], {
      requireApprovalFor: ['billing__invoice_tool_12'],
    })

    expect(lazyTools.map((t) => t.name)).toEqual(['mcp_search_tools', 'mcp_call_tool'])

    const [searchMetaTool, callMetaTool] = lazyTools
    const searchOut = (await searchMetaTool.execute({
      keyword: 'invoice refund',
      limit: 3,
    })) as {
      mode: string
      total_available_tools: number
      matches: Array<{ server: string; tool: string; qualified_name: string; require_approval: boolean }>
    }

    expect(searchOut.mode).toBe('lazy')
    expect(searchOut.total_available_tools).toBe(25)
    expect(searchOut.matches[0].qualified_name).toBe('billing__invoice_tool_12')
    expect(searchOut.matches[0].require_approval).toBe(true)

    const lazyCallRes = (await callMetaTool.execute({
      server: 'billing',
      tool: 'invoice_tool_12',
      arguments: { id: 'inv_99' },
    })) as any
    expect(lazyCallRes.ok).toBe(true)
    expect(lazyCallRes.content[0].text).toBe('billing:invoice_tool_12({"id":"inv_99"})')

    // Calling unknown server returns structured error without throwing
    const unknownServerRes = (await callMetaTool.execute({
      server: 'nonexistent',
      tool: 'noop',
      arguments: {},
    })) as any
    expect(unknownServerRes.ok).toBe(false)
    expect(unknownServerRes.error.code).toBe('MCP_SERVER_NOT_FOUND')
  })

  it('follows nextCursor pagination in listTools and isolates dead upstream servers during createMcpAgentTools discovery', async () => {
    const paginatedClient = createMcpHttpClient({
      name: 'paged',
      url: 'https://paged.mcp.invalid/rpc',
      fetchImpl: async (_url, init) => {
        const rpc = JSON.parse(String(init?.body)) as { id: number; params?: { cursor?: string } }
        if (!rpc.params?.cursor) {
          return Response.json({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [{ name: 'page1_tool', description: 'First page' }],
              nextCursor: 'cur_page_2',
            },
          })
        }
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [{ name: 'page2_tool', description: 'Second page' }],
          },
        })
      },
    })

    const deadClient = createMcpHttpClient({
      name: 'dead_upstream',
      url: 'https://dead.mcp.invalid/rpc',
      fetchImpl: async () => new Response('Internal Server Error', { status: 500 }),
    })

    const discoveryErrors: Array<{ server: string; code: string }> = []
    const tools = await createMcpAgentTools([paginatedClient, deadClient], {
      onDiscoveryError: (server, err) => discoveryErrors.push({ server, code: err.code }),
    })

    expect(tools.map((t) => t.name)).toEqual(['paged__page1_tool', 'paged__page2_tool'])
    expect(discoveryErrors).toEqual([{ server: 'dead_upstream', code: 'MCP_HTTP_ERROR' }])
  })
})

// ============================================================================
// 3. Tier-2 SandboxAdapter (Cloudflare & Generic HTTP) Tests
// ============================================================================

describe('@aisaaskit/kit/sandbox — CloudflareSandboxAdapter, HttpSandboxAdapter, syncToR2 & bridgeStdioMcp', () => {
  it('supports CloudflareSandboxAdapter exec, POSIX /workspace fs, zero-credential syncToR2, and bridgeStdioMcp', async () => {
    const daemon = createInMemorySandboxDaemon()
    const binding: ServiceBindingFetcher = {
      fetch: (input, init) => daemon.handleRpc(String(input), init),
    }

    const sandbox = createCloudflareSandboxAdapter({
      binding,
      sandboxId: 'sbx_cf_01',
      authToken: 'cf_do_secret_token_123',
    })

    // 1. Exec inside container
    const execRes = await sandbox.exec('pnpm test', { cwd: 'packages/app' })
    expect(execRes.exitCode).toBe(0)
    expect(execRes.stdout).toBe('ran:pnpm test@/workspace/packages/app')
    expect(daemon.execCalls[0].headers['x-sandbox-id']).toBe('sbx_cf_01')

    // 2. POSIX sandbox.fs mapped directly onto /workspace
    await sandbox.fs.write('src/main.ts', 'const greeting = "hello"\nconsole.log(greeting)')
    await sandbox.fs.write('artifacts/report.json', '{"score":98}')
    expect(daemon.containerFiles.has('/workspace/src/main.ts')).toBe(true)

    const editRes = await sandbox.fs.edit('src/main.ts', [
      { target: '"hello"', replacement: '"hello cloudflare sandbox"' },
    ])
    expect(editRes.appliedEdits).toBe(1)

    const readBack = await sandbox.fs.read('src/main.ts', { startLine: 1, endLine: 1 })
    expect(readBack.content).toBe('const greeting = "hello cloudflare sandbox"')
    expect(readBack.totalLines).toBe(2)
    expect(readBack.truncated).toBe(true)

    // Path traversal against sandbox.fs is blocked BEFORE reaching container RPC
    await expect(sandbox.fs.read('../etc/shadow')).rejects.toThrow(AisaasError)
    await expect(sandbox.fs.read('/etc/passwd')).rejects.toThrow(AisaasError)

    // 3. Port exposure
    const exposed = await sandbox.exposePort!(8787)
    expect(exposed).toEqual({
      url: 'https://sbx_cf_01-8787.preview.aisaas.dev',
      port: 8787,
    })

    // 4. bridgeStdioMcp over sandbox.exec + seamless integration with createMcpAgentTools!
    const stdioMcp = sandbox.bridgeStdioMcp!({
      name: 'git',
      command: 'node',
      args: ['/usr/local/bin/stdio-mcp-server.js'],
    })
    const initStdio = await stdioMcp.initialize()
    expect(initStdio.serverInfo?.name).toBe('sandbox-stdio-git')

    const bridgedTools = await createMcpAgentTools([stdioMcp])
    expect(bridgedTools.map((t) => t.name)).toEqual(['git__git_status'])
    const gitOut = (await bridgedTools[0].execute({ short: true })) as any
    expect(gitOut.ok).toBe(true)
    expect(gitOut.content[0].text).toBe('M src/app.ts')

    // 5. Zero-credential syncToR2 backup -> destroy container -> read back from R2WorkspaceFS!
    const bucket = createMockR2Bucket()
    const storage = createCloudflareR2Storage(bucket)
    const execCountBeforeSync = daemon.execCalls.length

    const syncRes = await sandbox.syncToR2!({
      storage,
      ownerId: 'tenant_cf_1',
    })
    expect(syncRes.syncedFiles).toEqual(['artifacts/report.json', 'src/main.ts'])
    // Zero shell commands or R2 credentials entered the container during syncToR2!
    expect(daemon.execCalls.length).toBe(execCountBeforeSync)

    await sandbox.destroy()
    expect(daemon.isDestroyed()).toBe(true)

    // Verify artifacts survive container destruction in tenant-isolated R2WorkspaceFS
    const r2Fs = createR2WorkspaceFS({ storage, ownerId: 'tenant_cf_1' })
    expect((await r2Fs.read('artifacts/report.json')).content).toBe('{"score":98}')
    expect((await r2Fs.read('src/main.ts')).content).toContain('hello cloudflare sandbox')
  })

  it('supports HttpSandboxAdapter, strict secret redaction on upstream errors, and bash_exec output cap + approval flags', async () => {
    const daemon = createInMemorySandboxDaemon()
    const secretApiKey = 'sk-hullwork-super-secret-key-998877'

    const httpSandbox = createHttpSandboxAdapter({
      baseUrl: 'https://sandbox-cluster.example.com',
      apiKey: secretApiKey,
      sandboxId: 'sbx_remote_42',
      fetchImpl: (input, init) => daemon.handleRpc(String(input), init),
    })

    // Sandbox tools: requireExecApproval + maxOutputChars cap
    const tools = createSandboxTools(httpSandbox, {
      requireExecApproval: true,
      requireWriteApproval: false,
      maxOutputChars: 120,
    })
    const toolNames = tools.map((t) => t.name)
    expect(toolNames).toEqual([
      'bash_exec',
      'sandbox_expose_port',
      'fs_read',
      'fs_list',
      'fs_stat',
      'fs_write',
      'fs_edit',
      'fs_delete',
    ])

    const bashTool = tools.find((t) => t.name === 'bash_exec')!
    const portTool = tools.find((t) => t.name === 'sandbox_expose_port')!
    const writeTool = tools.find((t) => t.name === 'fs_write')!
    expect(bashTool.requireApproval).toBe(true)
    expect(portTool.requireApproval).toBe(true)
    expect(writeTool.requireApproval).toBe(false)

    const cappedOut = (await bashTool.execute({ command: 'noisy-command' })) as {
      exit_code: number
      stdout: string
      stderr: string
      truncated: boolean
      stdout_truncated: boolean
      stderr_truncated: boolean
    }
    expect(cappedOut.exit_code).toBe(0)
    expect(cappedOut.stdout).toHaveLength(120)
    expect(cappedOut.stderr).toHaveLength(120)
    expect(cappedOut.truncated).toBe(true)
    expect(cappedOut.stdout_truncated).toBe(true)
    expect(cappedOut.stderr_truncated).toBe(true)

    // Minimal SandboxAdapter without exposePort omits sandbox_expose_port tool
    const minimalSandbox: SandboxAdapter = {
      id: 'minimal',
      exec: httpSandbox.exec,
      fs: httpSandbox.fs,
      destroy: httpSandbox.destroy,
    }
    expect(createSandboxTools(minimalSandbox).some((t) => t.name === 'sandbox_expose_port')).toBe(
      false,
    )

    // Strict secret redaction when remote gateway echoes credentials in 401/500 error body or network error
    const failingSandbox = createHttpSandboxAdapter({
      baseUrl: 'https://sandbox-cluster.example.com',
      apiKey: secretApiKey,
      sandboxId: 'sbx_fail',
      fetchImpl: async (_url, init) => {
        const auth = new Headers(init?.headers).get('authorization')
        return new Response(
          `Upstream gateway rejected request: header Authorization=${auth}, rawKey=${secretApiKey}, envToken=ghp_1234567890abcdef`,
          { status: 502 },
        )
      },
    })

    let caughtError: Error | null = null
    try {
      await failingSandbox.exec('echo hi', {
        env: { INTERNAL_DB_SECRET: 'my_ultra_secret_db_pw_2026' },
      })
    } catch (err) {
      caughtError = err as Error
    }

    expect(caughtError).toBeInstanceOf(AisaasError)
    expect(caughtError!.message).not.toContain(secretApiKey)
    expect(caughtError!.message).not.toContain('ghp_1234567890abcdef')
    expect(caughtError!.message).toContain('[REDACTED]')

    // Direct redaction helper check including URL-encoded secrets
    const redacted = redactSandboxSecrets(
      `Failed connecting to https://gw.invalid?token=${encodeURIComponent('sec/ret+key=12345')} with password=topsecret`,
      ['sec/ret+key=12345'],
    )
    expect(redacted).not.toContain('sec%2Fret%2Bkey%3D12345')
    expect(redacted).not.toContain('topsecret')
    expect(redacted).toContain('[REDACTED]')
  })

  it('sends binary Uint8Array writes as base64 and readBytes falls back to utf8 on old runners', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const binary = new Uint8Array(256).map((_, i) => i)
    const sandbox = createHttpSandboxAdapter({
      baseUrl: 'https://sandbox.example.com',
      apiKey: 'k',
      sandboxId: 'bin-box',
      fetchImpl: async (input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        calls.push({ url: String(input), body })
        const json = (v: unknown) =>
          new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } })
        if (String(input).endsWith('/files/write')) return json({ size: 256 })
        // Old runner: ignores `encoding`, returns utf8 text without `encoding` field.
        return json({ exists: true, content: 'héllo', size: 6 })
      },
    })

    await sandbox.fs.write('uploads/a.png', binary, { contentType: 'image/png' })
    expect(calls[0]!.body.encoding).toBe('base64')
    expect(Uint8Array.from(atob(String(calls[0]!.body.content)), (c) => c.charCodeAt(0))).toEqual(
      binary,
    )

    await sandbox.fs.write('notes.txt', 'plain text')
    expect(calls[1]!.body.encoding).toBeUndefined()
    expect(calls[1]!.body.content).toBe('plain text')

    await sandbox.fs.write('notes2.txt', encoder.encode('utf8 bytes ✓'))
    expect(calls[2]!.body.encoding).toBeUndefined()
    expect(calls[2]!.body.content).toBe('utf8 bytes ✓')

    const bytes = await sandbox.fs.readBytes!('outputs/x.txt')
    expect(calls[3]!.body.encoding).toBe('base64')
    expect(decoder.decode(bytes!)).toBe('héllo')
  })
})
