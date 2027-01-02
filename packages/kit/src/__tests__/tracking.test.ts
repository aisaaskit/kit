import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { FirstPartyEvent } from '@aisaaskit/core'
import {
  classifyTraffic,
  createTrackingRoutes,
  handleCollectEvents,
  normalizeRuntimeEnv,
  parseCollectEventPayloads,
  type TrackingConfig,
  type TrackingEnvBindings,
  type TrackingRouteContext,
} from '../tracking.js'
import {
  createBrowserTracker,
  detectBrowserEnv,
  getBrowserTracker,
  getTrackerRequestHeaders,
  isQaSession,
} from '../browser.js'

const events = {
  page_view: { source: 'client', properties: z.object({}).passthrough() },
  tool_started: { source: 'both', properties: z.object({ mode: z.enum(['quick', 'detailed']) }) },
  tool_generated: { source: 'server', properties: z.object({}) },
} as const

const config: TrackingConfig = { projectId: 'demo-tool', events }

function makeDb() {
  const rows: unknown[][] = []
  const prepared: string[] = []
  return {
    rows,
    prepared,
    prepare(query: string) {
      prepared.push(query)
      const stmt = {
        values: [] as unknown[],
        bind(...values: unknown[]) {
          stmt.values = values
          return stmt
        },
        async run() {
          rows.push(stmt.values)
        },
      }
      return stmt
    },
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      for (const s of statements) await s.run()
    },
  }
}

function makeEnv(overrides: Partial<TrackingEnvBindings> = {}) {
  const forwarded: Array<{ url: string; auth: string | null; events: FirstPartyEvent[] }> = []
  const db = makeDb()
  const env: TrackingEnvBindings = {
    ENVIRONMENT: 'sandbox',
    AISAAS_PROJECT_ID: 'demo-tool',
    AISAAS_DASHBOARD_TOKEN: 'tok_test',
    DB: db,
    DASHBOARD: {
      async fetch(input, init) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
        forwarded.push({
          url: String(input),
          auth: new Headers(init?.headers).get('authorization'),
          events: parsed.events,
        })
        return Response.json({ accepted: parsed.events.length })
      },
    },
    ...overrides,
  }
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) }
  return { env, db, forwarded, pending, ctx }
}

function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

describe('@aisaaskit/kit/tracking — env authority', () => {
  it('normalizes the Worker ENVIRONMENT binding, defaulting to production', () => {
    expect(normalizeRuntimeEnv('sandbox')).toBe('sandbox')
    expect(normalizeRuntimeEnv('  SANDBOX  ')).toBe('sandbox')
    expect(normalizeRuntimeEnv('local')).toBe('local')
    expect(normalizeRuntimeEnv('production')).toBe('production')
    expect(normalizeRuntimeEnv(undefined)).toBe('production')
    expect(normalizeRuntimeEnv('staging')).toBe('production')
  })

  it('stamps sandbox env + Worker project id even when the client spoofs env/project_id (TK-6539961cc955)', async () => {
    const { env, db, forwarded, pending, ctx } = makeEnv()
    const res = await handleCollectEvents(
      post('https://demo-sandbox.workers.dev/e', {
        events: [
          {
            event_id: 'evt_spoof_1',
            env: 'production',
            project_id: 'someone-else',
            event_name: 'page_view',
            visitor_id: 'v_human123456',
            path: '/pricing',
            props: {},
          },
        ],
      }),
      env,
      config,
      ctx,
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      count: 1,
      accepted: ['client:evt_spoof_1'],
      rejected: [],
    })
    await Promise.all(pending)
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]!.url).toBe(
      'https://dashboard.internal/v1/projects/demo-tool/environments/sandbox/events/batch',
    )
    expect(forwarded[0]!.auth).toBe('Bearer tok_test')
    expect(forwarded[0]!.events[0]).toMatchObject({
      event_id: 'client:evt_spoof_1',
      project_id: 'demo-tool',
      env: 'sandbox',
      traffic: 'human',
      is_internal: false,
    })
    expect(db.rows).toHaveLength(1)
  })

  it('falls back to config.projectId and production when bindings are unset', async () => {
    const { env, forwarded, pending, ctx } = makeEnv({
      ENVIRONMENT: undefined,
      AISAAS_PROJECT_ID: undefined,
    })
    await handleCollectEvents(
      post('https://demo.app/e', { event_name: 'page_view', env: 'local', project_id: 'x' }),
      env,
      config,
      ctx,
    )
    await Promise.all(pending)
    expect(forwarded[0]!.events[0]).toMatchObject({ project_id: 'demo-tool', env: 'production' })
  })
})

describe('@aisaaskit/kit/tracking — QA classification', () => {
  const req = (url: string, headers: Record<string, string> = {}) =>
    new Request(url, { method: 'POST', headers })

  it('keeps real sandbox visitors (visitor-*, v_*) human', () => {
    for (const visitor_id of ['visitor-abc123', 'v_human123456']) {
      const r = classifyTraffic(req('https://app-sandbox.workers.dev/e'), { visitor_id })
      expect(r).toMatchObject({ is_internal: false, traffic: 'human' })
    }
  })

  it('flags qa-*/ephemeral-* ids, ?qa=1|true, utm_source=qa, X-AISaaS-QA, cookie and referer', () => {
    const internal = [
      classifyTraffic(req('https://a.app/e'), { visitor_id: 'qa-bot-1' }),
      classifyTraffic(req('https://a.app/e'), { visitor_id: 'ephemeral-anon' }),
      classifyTraffic(req('https://a.app/e?qa=1'), { visitor_id: 'visitor-1' }),
      classifyTraffic(req('https://a.app/e?qa=true'), { visitor_id: 'visitor-1' }),
      classifyTraffic(req('https://a.app/e?utm_source=qa'), { visitor_id: 'user-123' }),
      classifyTraffic(req('https://a.app/e', { 'X-AISaaS-QA': '1' }), { visitor_id: 'visitor-1' }),
      classifyTraffic(req('https://a.app/e', { cookie: 'a=b; aisaas_qa=1' }), { visitor_id: 'v_1' }),
      classifyTraffic(req('https://a.app/e', { referer: 'https://a.app/?qa=1' }), { visitor_id: 'v_1' }),
      classifyTraffic(req('https://a.app/e'), { visitor_id: 'v_1', first_touch_utm_source: 'qa' }),
      classifyTraffic(req('https://a.app/e'), { visitor_id: 'v_1', is_internal: true }),
    ]
    for (const r of internal) expect(r).toMatchObject({ is_internal: true, traffic: 'internal' })
    expect(
      classifyTraffic(req('https://a.app/e?qa=0'), { visitor_id: 'v_1' }).is_internal,
    ).toBe(false)
  })

  it('returns single-event response shape with classification', async () => {
    const { env, ctx } = makeEnv()
    const res = await handleCollectEvents(
      post('https://a.app/e?utm_source=qa', { event_id: 'e1', event_name: 'page_view' }),
      env,
      config,
      ctx,
    )
    expect(await res.json()).toEqual({
      ok: true,
      event_id: 'client:e1',
      is_internal: true,
      traffic: 'internal',
      accepted: ['client:e1'],
    })
  })

  it('classifies unauthenticated mcp_handshake and headless/crawler UAs as bot while keeping api_key mcp_handshake human', () => {
    const anonHandshake = classifyTraffic(req('https://a.app/mcp'), {
      visitor_id: 'visitor-mcp-1',
      event_name: 'mcp_handshake',
      props: { auth_mode: 'anonymous' },
    })
    expect(anonHandshake).toMatchObject({ is_internal: false, traffic: 'bot' })
    expect(anonHandshake.reasons).toContain('unauthenticated_mcp_handshake')

    const missingAuthHandshake = classifyTraffic(req('https://a.app/mcp'), {
      visitor_id: 'visitor-mcp-2',
      event_name: 'mcp_handshake',
      props: {},
    })
    expect(missingAuthHandshake).toMatchObject({ is_internal: false, traffic: 'bot' })

    const apiKeyHandshake = classifyTraffic(req('https://a.app/mcp'), {
      visitor_id: 'visitor-mcp-3',
      event_name: 'mcp_handshake',
      props: { auth_mode: 'api_key' },
    })
    expect(apiKeyHandshake).toMatchObject({ is_internal: false, traffic: 'human' })

    for (const ua of [
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
      'Playwright/1.49.0',
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'curl/8.5.0',
      'undici',
    ]) {
      const botRes = classifyTraffic(req('https://a.app/e', { 'user-agent': ua }), {
        visitor_id: 'visitor-1',
        event_name: 'page_view',
      })
      expect(botRes).toMatchObject({ is_internal: false, traffic: 'bot' })
      expect(botRes.reasons).toContain('bot_user_agent')
    }

    const normalBrowser = classifyTraffic(
      req('https://a.app/e', {
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      }),
      { visitor_id: 'visitor-human-1', event_name: 'page_view' },
    )
    expect(normalBrowser).toMatchObject({ is_internal: false, traffic: 'human' })

    // Explicit QA/internal signal takes precedence over bot classification
    const qaBot = classifyTraffic(
      req('https://a.app/mcp?utm_source=qa', { 'user-agent': 'Playwright/1.49.0' }),
      { visitor_id: 'visitor-1', event_name: 'mcp_handshake', props: { auth_mode: 'anonymous' } },
    )
    expect(qaBot).toMatchObject({ is_internal: true, traffic: 'internal' })
  })
})

describe('@aisaaskit/kit/tracking — batching, validation & dedup', () => {
  it('parses single and batch payloads', () => {
    const single = parseCollectEventPayloads({ event_name: 'page_view' })
    expect(single).toMatchObject({ ok: true, isBatch: false })
    const batch = parseCollectEventPayloads({
      events: [{ event_name: 'page_view' }, { event_name: 'page_view', path: '/pricing' }],
    })
    expect(batch.ok && batch.events).toHaveLength(2)
    expect(parseCollectEventPayloads({ events: [] }).ok).toBe(false)
  })

  it('dedups repeated event ids in one batch and stores/forwards once', async () => {
    const { env, db, forwarded, pending, ctx } = makeEnv()
    const res = await handleCollectEvents(
      post('https://a.app/e', {
        events: [
          { event_id: 'dup', event_name: 'page_view', visitor_id: 'v_1' },
          { event_id: 'dup', event_name: 'page_view', visitor_id: 'v_1' },
          { event_id: 'other', event_name: 'page_view', visitor_id: 'v_1' },
        ],
      }),
      env,
      config,
      ctx,
    )
    const body = (await res.json()) as { accepted: string[] }
    expect(body.accepted).toEqual(['client:dup', 'client:other'])
    expect(db.rows).toHaveLength(2)
    expect(db.prepared[0]).toContain('INSERT INTO first_party_events')
    expect(db.prepared[0]).toContain('ON CONFLICT DO NOTHING')
    await Promise.all(pending)
    expect(forwarded[0]!.events.map((e) => e.event_id)).toEqual(['client:dup', 'client:other'])
  })

  it('uses dialect-aware insert-ignore SQL across mysql (INSERT IGNORE) and postgres/sqlite (ON CONFLICT DO NOTHING)', async () => {
    const mysqlSqls: string[] = []
    const mysqlAdapter = {
      dialect: 'mysql' as const,
      async query<T = Record<string, unknown>>() {
        return [] as T[]
      },
      async first<T = Record<string, unknown>>() {
        return null as T | null
      },
      async run(sql: string) {
        mysqlSqls.push(sql)
        return { changes: 1 }
      },
    }
    const { env: mysqlEnv, pending: mysqlPending, ctx: mysqlCtx } = makeEnv({ DB: mysqlAdapter })
    const mysqlRes = await handleCollectEvents(
      post('https://a.app/e', { event_id: 'my1', event_name: 'page_view', visitor_id: 'v_1' }),
      mysqlEnv,
      config,
      mysqlCtx,
    )
    expect(mysqlRes.status).toBe(200)
    expect(mysqlSqls[0]).toContain('INSERT IGNORE INTO first_party_events')
    expect(mysqlSqls[0]).not.toContain('ON CONFLICT')
    await Promise.all(mysqlPending)

    const pgSqls: string[] = []
    const pgAdapter = {
      dialect: 'postgres' as const,
      async query<T = Record<string, unknown>>() {
        return [] as T[]
      },
      async first<T = Record<string, unknown>>() {
        return null as T | null
      },
      async run(sql: string) {
        pgSqls.push(sql)
        return { changes: 1 }
      },
    }
    const { env: pgEnv, pending: pgPending, ctx: pgCtx } = makeEnv({ DB: pgAdapter })
    const pgRes = await handleCollectEvents(
      post('https://a.app/e', { event_id: 'pg1', event_name: 'page_view', visitor_id: 'v_1' }),
      pgEnv,
      config,
      pgCtx,
    )
    expect(pgRes.status).toBe(200)
    expect(pgSqls[0]).toContain('INSERT INTO first_party_events')
    expect(pgSqls[0]).toContain('ON CONFLICT DO NOTHING')
    expect(pgSqls[0]).not.toContain('INSERT OR IGNORE')
    await Promise.all(pgPending)
  })

  it('rejects unknown, server-only and invalid-prop events (400 single, rejected[] in batch)', async () => {
    const { env, ctx } = makeEnv()
    const unknown = await handleCollectEvents(
      post('https://a.app/e', { event_name: 'nope' }),
      env,
      config,
      ctx,
    )
    expect(unknown.status).toBe(400)
    expect(await unknown.json()).toEqual({ ok: false, error: 'Unknown tracking event "nope"' })

    const serverOnly = await handleCollectEvents(
      post('https://a.app/e', { event_name: 'tool_generated' }),
      env,
      config,
      ctx,
    )
    expect(serverOnly.status).toBe(400)
    expect(await serverOnly.json()).toEqual({ error: 'Invalid client event' })

    const batch = await handleCollectEvents(
      post('https://a.app/e', {
        events: [
          { event_id: 'a', event_name: 'nope' },
          { event_id: 'b', event_name: 'tool_started', props: { mode: 'bad' } },
          { event_id: 'c', event_name: 'tool_started', props: { mode: 'quick' } },
        ],
      }),
      env,
      config,
      ctx,
    )
    expect(await batch.json()).toEqual({
      ok: true,
      count: 1,
      accepted: ['client:c'],
      rejected: [
        { event_id: 'client:a', reason: 'Unknown tracking event "nope"' },
        { event_id: 'client:b', reason: 'Invalid client event' },
      ],
    })
  })

  it('maps the forward payload fields (actor_key, session, utm, referrer)', async () => {
    const { env, forwarded, pending, ctx } = makeEnv()
    await handleCollectEvents(
      post('https://a.app/e', {
        event_id: 'f1',
        event_name: 'page_view',
        occurred_at: '2026-12-22T00:00:00.000Z',
        visitor_id: 'v_abc',
        session_id: 'sess_1',
        operation_id: 'op_1',
        path: '/x',
        utm_source: 'google',
        first_touch_utm_source: 'bing',
        referrer: 'https://ref.example/',
        props: { a: 1 },
      }),
      env,
      config,
      ctx,
    )
    await Promise.all(pending)
    expect(forwarded[0]!.events[0]).toEqual({
      event_id: 'client:f1',
      project_id: 'demo-tool',
      env: 'sandbox',
      event_name: 'page_view',
      occurred_at: '2026-12-22T00:00:00.000Z',
      actor_key: 'anon:v_abc',
      visitor_id: 'v_abc',
      session_id: 'sess_1',
      operation_id: 'op_1',
      path: '/x',
      is_internal: false,
      traffic: 'human',
      schema_version: '1.0.0',
      utm_source: 'google',
      first_touch_utm_source: 'bing',
      acquisition_type: 'seo',
      props: { a: 1, referrer: 'https://ref.example/' },
    })
  })

  it('honours enabled() gate, requireDatabase and skips forwarding without token', async () => {
    const { env, forwarded, pending, ctx } = makeEnv({ DB: undefined, AISAAS_DASHBOARD_TOKEN: undefined })
    const off = await handleCollectEvents(
      post('https://a.app/e', { event_name: 'page_view' }),
      env,
      { ...config, enabled: () => false },
      ctx,
    )
    expect(off.status).toBe(404)
    const noDb = await handleCollectEvents(
      post('https://a.app/e', { event_name: 'page_view' }),
      env,
      { ...config, requireDatabase: true },
      ctx,
    )
    expect(noDb.status).toBe(503)
    const ok = await handleCollectEvents(
      post('https://a.app/e', { event_name: 'page_view' }),
      env,
      config,
      ctx,
    )
    expect(ok.status).toBe(200)
    await Promise.all(pending)
    expect(forwarded).toHaveLength(0)
    const badJson = await handleCollectEvents(
      new Request('https://a.app/e', { method: 'POST', body: '{' }),
      env,
      config,
    )
    expect(badJson.status).toBe(400)
  })

  it('createTrackingRoutes registers POST /e and /api/events and tolerates missing executionCtx', async () => {
    const routes = new Map<string, (c: TrackingRouteContext) => Promise<Response>>()
    createTrackingRoutes({ post: (path, handler) => routes.set(path, handler) }, config)
    expect([...routes.keys()]).toEqual(['/e', '/api/events'])
    const { env } = makeEnv({ AISAAS_DASHBOARD_TOKEN: undefined })
    const c = {
      req: { raw: post('https://a.app/api/events', { event_name: 'page_view' }) },
      env,
      get executionCtx(): never {
        throw new Error('This context has no ExecutionContext')
      },
    }
    const res = await routes.get('/api/events')!(c)
    expect(res.status).toBe(200)
  })
})

describe('@aisaaskit/kit/browser — tracker singleton & env detection', () => {
  it('detects env from hostname', () => {
    expect(detectBrowserEnv('localhost')).toBe('local')
    expect(detectBrowserEnv('[::1]')).toBe('local')
    expect(detectBrowserEnv('myapp.local')).toBe('local')
    expect(detectBrowserEnv('demo.example-account.workers.dev')).toBe('sandbox')
    expect(detectBrowserEnv('sandbox.returnflow.app')).toBe('sandbox')
    expect(detectBrowserEnv('returnflow-sandbox.example.com')).toBe('sandbox')
    expect(detectBrowserEnv('https://returnflow.app/pricing')).toBe('production')
  })

  it('detects QA sessions from URL markers', () => {
    expect(isQaSession('https://a.app/?qa=1')).toBe(true)
    expect(isQaSession('https://a.app/?qa=true')).toBe(true)
    expect(isQaSession('https://a.app/?utm_source=qa')).toBe(true)
    expect(isQaSession('https://a.app/?internal=1')).toBe(true)
    expect(isQaSession('https://a.app/?utm_source=google')).toBe(false)
  })

  it('mirrors the visitor id into the legacy aisaasVisitor key', async () => {
    const store = new Map<string, string>([['aisaasVisitor', 'legacy-uuid']])
    const t = createBrowserTracker({
      endpoint: '/e',
      projectId: 'p',
      flushIntervalMs: 0,
      autoFlushOnUnload: false,
      storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
    })
    expect(t.visitorId).toBe('legacy-uuid')
    expect(store.get('aisaas_visitor_id')).toBe('legacy-uuid')
    await t.destroy()
  })

  it('getBrowserTracker is a singleton with hostname env and feeds request headers', async () => {
    expect(() => getBrowserTracker()).toThrow(/config/)
    const t = getBrowserTracker({
      projectId: 'p',
      flushIntervalMs: 0,
      autoFlushOnUnload: false,
      locationHref: 'https://demo-sandbox.workers.dev/',
    })
    expect(getBrowserTracker({ projectId: 'other' })).toBe(t)
    expect(t.pageView('/')?.env).toBe('sandbox')
    expect(getTrackerRequestHeaders()).toEqual({
      'Content-Type': 'application/json',
      'X-Visitor-Id': t.visitorId,
    })
    await t.destroy()
  })
})
