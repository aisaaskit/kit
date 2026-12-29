import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  consoleFetchJson,
  ConsoleHttpError,
  DEFAULT_WRITE_RETRY_DELAYS_MS,
  formatConsoleHttpErrorReason,
  redactConsoleErrorBody,
  resolveConsoleConnection,
  resolveConsoleErrorRetryable,
} from '../core/console-client.js'
import { runCli } from '../index.js'
import { compileAppGraph, pushAppGraphToDashboard } from '../services/project/graph.js'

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
        'project_id: dtcshield',
        'name: DTCShield',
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
              projects: [{ project_id: 'dtcshield', name: 'DTCShield', site_type: 'ai_tool' }],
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
                project_id: 'dtcshield',
                name: 'DTCShield',
                site_type: receivedPayload.site_type,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const registerArgv = [
      'project',
      'register',
      '--project',
      'dtcshield',
      '--dir',
      projDir,
      '--env',
      'production',
      '--url',
      'https://console.example.test',
      '--token',
      'tok_reg',
      '--json',
    ]
    // Undeclared --journey on a write command is refused before any POST, with the profile.yaml hint.
    const rejected = await runCli([...registerArgv.slice(0, -1), '--journey', 'page_engaged,scan_started', '--json'])
    expect(rejected.exitCode).toBe(2)
    const rejectedEnv = JSON.parse(rejected.stdout) as { error?: { code?: string; reason?: string } }
    expect(rejectedEnv.error?.code).toBe('UNKNOWN_FLAG')
    expect(rejectedEnv.error?.reason).toContain('Flag "--journey"')
    expect(rejectedEnv.error?.reason).toContain('.aisaas/profile.yaml')
    expect(rejectedEnv.error?.reason).toContain('funnels:')
    expect(postAttempts).toBe(0)

    const res = await runCli(registerArgv)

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
      'dtcshield',
      '--env',
      'production',
      '--channel',
      'directory',
      '--target-name',
      'Product Hunt',
      '--submitted-url',
      'https://dtcshield.com',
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

// A05: the retry backoff timer must keep a fresh CLI process alive. Previously the timer was
// unref'd, so a first-response 503 made `node dist/bin.js ... --json` exit 0 with empty stdout.
describe('A05: dist/bin.js keeps the process alive across 5xx retry backoff', () => {
  const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/bin.js')
  const PRELOAD = `
let tries = 0
const ids = []
const methods = []
const idemKeys = []
const mode = process.env.A05_FAKE_MODE
globalThis.fetch = async (_url, init) => {
  tries += 1
  const h = init && init.headers ? init.headers : {}
  ids.push(h['X-Request-Id'] || h['x-request-id'] || '')
  idemKeys.push(h['X-Idempotency-Key'] || h['x-idempotency-key'] || '')
  methods.push((init && init.method) || 'GET')
  if (mode === 'writeNotRetryable') {
    return Response.json(
      {
        ok: false,
        error: { code: 'WRITE_REJECTED', message: 'rejected for Bearer abcdefghijklmnop', retryable: false },
        debug: { access_token: 'tok_live_supersecret123', note: 'key sk_live_ABCDEFGH12345678 leaked' },
      },
      { status: 500 },
    )
  }
  const fail = mode === 'always503' || mode === 'write503' || (mode === '503then200' && tries === 1)
  return Response.json(
    fail ? { ok: false, error: { code: 'TEMPORARY', message: 'later', retryable: true } } : { workspaces: [] },
    { status: fail ? 503 : 200 },
  )
}
process.on('exit', () => process.stderr.write('\\n__A05__' + JSON.stringify({ tries, ids, methods, idemKeys }) + '\\n'))
`

  const WORKSPACE_LIST = ['console', 'workspace', 'list', '--env', 'sandbox', '--json']
  const DISTRIBUTION_ADD = [
    'growth', 'distribution', 'add', '--project', 'dtcshield', '--env', 'sandbox',
    '--channel', 'directory', '--target-name', 'Product Hunt',
    '--submitted-url', 'https://dtcshield.com', '--status', 'submitted', '--json',
  ]

  function runBin(
    mode: '200' | '503then200' | 'always503' | 'write503' | 'writeNotRetryable',
    args: string[] = WORKSPACE_LIST,
  ) {
    const dir = makeTempDir('aisaas-a05-')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const preload = join(dir, 'fake-fetch.mjs')
    writeFileSync(preload, PRELOAD)
    const env: NodeJS.ProcessEnv = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith('AISAAS_') && !k.startsWith('VITEST') && k !== 'NODE_OPTIONS') env[k] = v
    }
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      AISAAS_NO_UPDATE_CHECK: '1',
      AISAAS_NO_TELEMETRY: '1',
      AISAAS_AUTO_SYNC_TELEMETRY: '0',
      AISAAS_CONSOLE_URL: 'http://127.0.0.1:9',
      AISAAS_CONSOLE_TOKEN: 'tok_a05_fake',
      A05_FAKE_MODE: mode,
      AISAAS_HTTP_RETRY_DELAYS_MS: '10,10,10',
    })
    const r = spawnSync(
      process.execPath,
      ['--import', preload, BIN_PATH, ...args],
      { cwd: dir, env, encoding: 'utf8', timeout: 20_000 },
    )
    const marker = /__A05__(\{.*\})/.exec(r.stderr ?? '')
    type Trace = { tries: number; ids: string[]; methods: string[]; idemKeys: string[] }
    const trace: Trace = marker
      ? (JSON.parse(marker[1]) as Trace)
      : { tries: -1, ids: [], methods: [], idemKeys: [] }
    const lines = (r.stdout ?? '').trim().split('\n').filter((l) => l.trim().length > 0)
    return { status: r.status, signal: r.signal, stdout: r.stdout ?? '', lines, trace }
  }

  it('503 -> 200: fetch called twice with stable request id, exit 0, exactly one JSON envelope', () => {
    const r = runBin('503then200')
    expect(r.signal).toBeNull()
    expect(r.trace.tries).toBe(2)
    expect(r.trace.ids[0]).toBeTruthy()
    expect(r.trace.ids[1]).toBe(r.trace.ids[0])
    expect(r.status).toBe(0)
    expect(r.lines).toHaveLength(1)
    const env = JSON.parse(r.lines[0]!) as { ok: boolean; command_id: string; data: { count: number } }
    expect(env.ok).toBe(true)
    expect(env.command_id).toBe('console.workspace.list')
    expect(env.data.count).toBe(0)
  })

  it('direct 200: fetch called once, exit 0, exactly one JSON envelope', () => {
    const r = runBin('200')
    expect(r.trace.tries).toBe(1)
    expect(r.status).toBe(0)
    expect(r.lines).toHaveLength(1)
    expect((JSON.parse(r.lines[0]!) as { command_id: string }).command_id).toBe('console.workspace.list')
  })

  it('persistent 503: bounded retries, non-zero exit, structured JSON error (no empty success)', () => {
    const r = runBin('always503')
    expect(r.trace.tries).toBe(3)
    expect(r.status).not.toBe(0)
    expect(r.lines).toHaveLength(1)
    const env = JSON.parse(r.lines[0]!) as { ok: boolean; command_id: string; error: { code: string } | null }
    expect(env.ok).toBe(false)
    expect(env.command_id).toBe('console.workspace.list')
    expect(env.error?.code).toBeTruthy()
  })

  it('write with persistent retryable 503: bounded retries with one stable idempotency key, structured error', () => {
    const r = runBin('write503', DISTRIBUTION_ADD)
    expect(r.signal).toBeNull()
    // 1 initial + 3 retries (AISAAS_HTTP_RETRY_DELAYS_MS has 3 entries)
    expect(r.trace.tries).toBe(4)
    expect(new Set(r.trace.methods)).toEqual(new Set(['POST']))
    expect(r.trace.idemKeys[0]).toBeTruthy()
    expect(new Set(r.trace.idemKeys).size).toBe(1)
    expect(new Set(r.trace.ids).size).toBe(1)
    expect(r.status).not.toBe(0)
    expect(r.lines).toHaveLength(1)
    const env = JSON.parse(r.lines[0]!) as {
      ok: boolean
      command_id: string
      data?: unknown
      error: { code: string; retryable?: boolean; reason?: string; details?: { attempts?: number } } | null
    }
    expect(env.ok).toBe(false)
    expect(env.command_id).toBe('growth.distribution.add')
    expect(env.error?.code).toBe('HTTP_503')
    expect(env.error?.details?.attempts).toBe(4)
    expect(env.error?.retryable).toBe(true)
    expect(env.error?.reason).toContain('returned HTTP 503: later')
    expect(env.error?.reason).not.toContain('[object Object]')
  })

  it('write with retryable:false 500: never replayed, structured error', () => {
    const r = runBin('writeNotRetryable', DISTRIBUTION_ADD)
    expect(r.signal).toBeNull()
    expect(r.trace.tries).toBe(1)
    expect(r.trace.methods).toEqual(['POST'])
    expect(r.status).not.toBe(0)
    expect(r.lines).toHaveLength(1)
    const env = JSON.parse(r.lines[0]!) as {
      ok: boolean
      command_id: string
      data?: unknown
      error: { code: string; retryable?: boolean; reason?: string; details?: { attempts?: number } } | null
    }
    expect(env.ok).toBe(false)
    expect(env.command_id).toBe('growth.distribution.add')
    expect(env.error?.code).toBe('HTTP_500')
    expect(env.error?.details?.attempts).toBe(1)
    // server said retryable:false -> must not be reported as retryable
    expect(env.error?.retryable).toBe(false)
    expect(env.error?.reason).toContain('returned HTTP 500: rejected for Bearer [REDACTED]')
    expect(env.error?.reason).not.toContain('[object Object]')
    // echoed server body is redacted
    expect(r.stdout).not.toContain('abcdefghijklmnop')
    expect(r.stdout).not.toContain('supersecret123')
    expect(r.stdout).not.toContain('ABCDEFGH12345678')
    const data = env.data as { error?: { code?: string }; debug?: { access_token?: string } }
    expect(data.error?.code).toBe('WRITE_REJECTED')
    expect(data.debug?.access_token).toBe('[REDACTED]')
  })
})

describe('Console HTTP error wrapping: retryable passthrough, nested reason, redacted body', () => {
  it('resolveConsoleErrorRetryable honours explicit server signals and falls back to status', () => {
    expect(resolveConsoleErrorRetryable(500, { error: { retryable: false } })).toBe(false)
    expect(resolveConsoleErrorRetryable(500, { retryable: false })).toBe(false)
    expect(resolveConsoleErrorRetryable(400, { error: { retryable: true } })).toBe(true)
    expect(resolveConsoleErrorRetryable(503, { error: 'x' })).toBe(true)
    expect(resolveConsoleErrorRetryable(429, null)).toBe(true)
    expect(resolveConsoleErrorRetryable(404, null)).toBe(false)
    expect(resolveConsoleErrorRetryable(503, {}, new Headers({ 'x-retryable': 'false' }))).toBe(false)
    const err = new ConsoleHttpError({ status: 500, body: { error: { message: 'nope', retryable: false } }, path: '/v1/x', env: 'sandbox' })
    expect(err.retryable).toBe(false)
  })

  it('formatConsoleHttpErrorReason reads nested error.message / reason and never prints [object Object]', () => {
    expect(formatConsoleHttpErrorReason('/p', 500, { error: { message: 'boom' } })).toBe('AISaaS Console /p returned HTTP 500: boom')
    expect(formatConsoleHttpErrorReason('/p', 500, { error: { reason: 'why' } })).toBe('AISaaS Console /p returned HTTP 500: why')
    expect(formatConsoleHttpErrorReason('/p', 502, { error: { code: 'X' } })).toBe('AISaaS Console /p returned HTTP 502')
    expect(formatConsoleHttpErrorReason('/p', 502, '<html>')).toBe('AISaaS Console /p returned HTTP 502')
  })

  it('redactConsoleErrorBody masks token-like keys and bearer/API-key substrings without changing shape', () => {
    const out = redactConsoleErrorBody({
      error: { code: 'E', message: 'Authorization: Bearer abcdefghijkl1234' },
      token: 'tok_abc12345678',
      nested: [{ api_key: 'k-123456789', has_token: true, count: 3 }],
    }) as Record<string, unknown>
    expect(out).toEqual({
      error: { code: 'E', message: 'Authorization: Bearer [REDACTED]' },
      token: '[REDACTED]',
      nested: [{ api_key: '[REDACTED]', has_token: true, count: 3 }],
    })
  })
})
