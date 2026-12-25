import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  consoleFetchJson,
  ConsoleHttpError,
  DEFAULT_WRITE_RETRY_DELAYS_MS,
  resolveConsoleConnection,
} from '../core/console-client.js'
import { runCli } from '../index.js'
import { compileAppGraph, pushAppGraphToDashboard } from '../services/graph.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.AISAAS_HTTP_RETRY_DELAYS_MS
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
})

describe('TK-0adc9d0e165d: Auto-retry retryable HTTP 5xx across writes & preserve site_type in project register', () => {
  it('exports 3x exponential backoff schedule [500, 1500, 3000] ms by default', () => {
    expect([...DEFAULT_WRITE_RETRY_DELAYS_MS]).toEqual([500, 1500, 3000])
  })

  it('consoleFetchJson retries POST on HTTP 500/502/503/504 when retryable:true with stable X-Request-Id & X-Idempotency-Key', async () => {
    const conn = resolveConsoleConnection({
      url: 'https://console.example.test',
      token: 'tok_retry_test',
    })

    const seenReqIds: string[] = []
    const seenIdemKeys: string[] = []
    let calls = 0
    const flakyFetch: typeof fetch = async (_input, init) => {
      calls += 1
      const headers = (init?.headers ?? {}) as Record<string, string>
      seenReqIds.push(headers['X-Request-Id'] ?? headers['x-request-id'] ?? '')
      seenIdemKeys.push(headers['X-Idempotency-Key'] ?? headers['x-idempotency-key'] ?? '')
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: 'D1_ERROR: Network connection lost (7403)', retryable: true }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        )
      }
      if (calls === 2) {
        return new Response(
          JSON.stringify({ error: { message: 'Bad Gateway', retryable: true } }),
          { status: 502, headers: { 'content-type': 'application/json' } },
        )
      }
      if (calls === 3) {
        return new Response(
          JSON.stringify({ error: 'Gateway Timeout', retryable: true }),
          { status: 504, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true, id: 'created-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const res = await consoleFetchJson<{ ok: boolean; id: string }>(conn, '/v1/write-op', {
      method: 'POST',
      body: { hello: 'world' },
      retryDelaysMs: [1, 1, 1],
      fetchImpl: flakyFetch,
    })

    expect(res.ok).toBe(true)
    expect(res.id).toBe('created-1')
    expect(calls).toBe(4)
    expect(seenReqIds[0]).toMatch(/^req-/)
    expect(new Set(seenReqIds).size).toBe(1)
    expect(seenIdemKeys).toEqual(seenReqIds)
  })

  it('consoleFetchJson does NOT retry POST when retryable:false is explicitly returned on HTTP 500', async () => {
    const conn = resolveConsoleConnection({
      url: 'https://console.example.test',
      token: 'tok_retry_test',
    })

    let calls = 0
    await expect(
      consoleFetchJson(conn, '/v1/write-op', {
        method: 'POST',
        body: { bad: true },
        retryDelaysMs: [1, 1, 1],
        fetchImpl: async () => {
          calls += 1
          return new Response(
            JSON.stringify({ error: 'Permanent schema violation', retryable: false }),
            { status: 500, headers: { 'content-type': 'application/json' } },
          )
        },
      }),
    ).rejects.toThrow(ConsoleHttpError)
    expect(calls).toBe(1)
  })

  it('pushAppGraphToDashboard retries retryable HTTP 500/503 with stable request_id and reports full attempts on exhaustion', async () => {
    const projDir = makeTempDir('aisaas-tk-graph-5xx-')
    writeFileSync(join(projDir, 'aisaas.config.ts'), `export default { projectId: 'graph-retry-app' }\n`, 'utf8')
    const graph = compileAppGraph(projDir)

    const seenReqIds: string[] = []
    let calls = 0
    const recoveringFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      calls += 1
      const headers = (init?.headers ?? {}) as Record<string, string>
      seenReqIds.push(headers['X-Request-Id'] ?? headers['x-request-id'] ?? '')
      if (calls <= 2) {
        return new Response(
          JSON.stringify({ error: 'D1_ERROR: 7403 transient', retryable: true }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true, graph_id: 'g-recovered' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const okRes = await pushAppGraphToDashboard(graph, 'production', {
      url: 'https://console.example.test',
      token: 'tok_graph',
      fetchImpl: recoveringFetch as unknown as typeof fetch,
      retryDelaysMs: [1, 1, 1],
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.attempts).toBe(3)
    expect(okRes.graph_id).toBe('g-recovered')
    expect(okRes.request_id).toMatch(/^req-/)
    expect(new Set(seenReqIds).size).toBe(1)

    const persistent500 = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'D1_ERROR: 7403', retryable: true }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const failRes = await pushAppGraphToDashboard(graph, 'production', {
      url: 'https://console.example.test',
      token: 'tok_graph',
      fetchImpl: persistent500 as unknown as typeof fetch,
      retryDelaysMs: [1, 1, 1],
    })
    expect(failRes.ok).toBe(false)
    expect(failRes.status).toBe(500)
    expect(failRes.retryable).toBe(true)
    expect(failRes.attempts).toBe(4)
    expect(persistent500).toHaveBeenCalledTimes(4)
  })

  it('project register preserves remote ai_tool when --site-type is omitted and profile.yaml only sets template: tool-first, retries HTTP 500, and improves --journey UNKNOWN_FLAG notice', async () => {
    process.env.AISAAS_HTTP_RETRY_DELAYS_MS = '1,1,1'
    const projDir = makeTempDir('aisaas-tk-reg-dtc-')
    mkdirSync(join(projDir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(projDir, '.aisaas', 'profile.yaml'),
      [
        'project_id: shopguard',
        'name: ShopGuard',
        'template: tool-first',
        'funnels:',
        '  - id: core_scan_funnel',
        '    events: [page_engaged, scan_started, scan_completed]',
      ].join('\n') + '\n',
      'utf8',
    )

    let postAttempts = 0
    const postReqIds: string[] = []
    let receivedPayload: Record<string, unknown> = {}

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'GET' && url.endsWith('/v1/projects')) {
          return new Response(
            JSON.stringify({
              projects: [{ project_id: 'shopguard', name: 'ShopGuard', site_type: 'ai_tool' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (method === 'POST' && url.endsWith('/v1/projects')) {
          postAttempts += 1
          const headers = (init?.headers ?? {}) as Record<string, string>
          postReqIds.push(headers['X-Request-Id'] ?? headers['x-request-id'] ?? '')
          receivedPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          if (postAttempts <= 2) {
            return new Response(
              JSON.stringify({ error: 'D1_ERROR: 7403', retryable: true }),
              { status: 500, headers: { 'content-type': 'application/json' } },
            )
          }
          return new Response(
            JSON.stringify({
              ok: true,
              project: {
                project_id: 'shopguard',
                name: 'ShopGuard',
                site_type: receivedPayload.site_type,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const res = await runCli([
      'project',
      'register',
      '--project',
      'shopguard',
      '--dir',
      projDir,
      '--env',
      'production',
      '--journey',
      'page_engaged,scan_started',
      '--url',
      'https://console.example.test',
      '--token',
      'tok_reg',
      '--json',
    ])

    expect(res.exitCode).toBe(0)
    const env = JSON.parse(res.stdout) as {
      ok: boolean
      data: { site_type: string; requested_site_type: string; canonical_site_type: string }
      notices?: string[]
    }
    expect(env.ok).toBe(true)
    expect(postAttempts).toBe(3)
    expect(new Set(postReqIds).size).toBe(1)
    expect(receivedPayload.site_type).toBe('ai_tool')
    expect(env.data.site_type).toBe('ai_tool')
    expect(
      env.notices?.some((n) => n.includes('Preserved existing remote site_type "ai_tool"')),
    ).toBe(true)
    expect(
      env.notices?.some(
        (n) =>
          n.includes('UNKNOWN_FLAG: Flag "--journey"') &&
          n.includes('.aisaas/profile.yaml') &&
          n.includes('funnels:'),
      ),
    ).toBe(true)
  })

  it('project register reads explicit site_type from .aisaas/profile.yaml without needing remote lookup', async () => {
    const projDir = makeTempDir('aisaas-tk-reg-prof-')
    mkdirSync(join(projDir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(projDir, '.aisaas', 'profile.yaml'),
      'project_id: my-ai-app\nname: My AI App\nsite_type: ai_tool\ntemplate: tool-first\n',
      'utf8',
    )

    const res = await runCli([
      'project',
      'register',
      '--project',
      'my-ai-app',
      '--dir',
      projDir,
      '--env',
      'production',
      '--dry-run',
      '--json',
    ])

    expect(res.exitCode).toBe(0)
    const env = JSON.parse(res.stdout) as { ok: boolean; data: { site_type: string; payload: { site_type: string } } }
    expect(env.ok).toBe(true)
    expect(env.data.site_type).toBe('ai_tool')
    expect(env.data.payload.site_type).toBe('ai_tool')
  })

  it('growth distribution add retries transient HTTP 500/502 with stable X-Request-Id and succeeds', async () => {
    process.env.AISAAS_HTTP_RETRY_DELAYS_MS = '1,1,1'
    let attempts = 0
    const reqIds: string[] = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        attempts += 1
        const headers = (init?.headers ?? {}) as Record<string, string>
        reqIds.push(headers['X-Request-Id'] ?? headers['x-request-id'] ?? '')
        if (attempts === 1) {
          return new Response(
            JSON.stringify({ error: 'D1_ERROR: 7403', retryable: true }),
            { status: 500, headers: { 'content-type': 'application/json' } },
          )
        }
        if (attempts === 2) {
          return new Response(
            JSON.stringify({ error: 'Bad Gateway', retryable: true }),
            { status: 502, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({ ok: true, id: 'dist-123', channel: 'directory', status: 'submitted' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }),
    )

    const res = await runCli([
      'growth',
      'distribution',
      'add',
      '--project',
      'shopguard',
      '--env',
      'production',
      '--channel',
      'directory',
      '--target-name',
      'Product Hunt',
      '--submitted-url',
      'https://shopguard.com',
      '--status',
      'submitted',
      '--url',
      'https://console.example.test',
      '--token',
      'tok_dist',
      '--json',
    ])

    expect(res.exitCode).toBe(0)
    const env = JSON.parse(res.stdout) as { ok: boolean; data: { id: string } }
    expect(env.ok).toBe(true)
    expect(env.data.id).toBe('dist-123')
    expect(attempts).toBe(3)
    expect(reqIds[0]).toMatch(/^req-/)
    expect(new Set(reqIds).size).toBe(1)
  })
})
