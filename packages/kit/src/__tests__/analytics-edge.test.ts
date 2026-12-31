import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { compileTrackingArtifacts, defineTracking, type FirstPartyEvent, type UsageCostRecord } from '@aisaaskit/core'
import {
  classifyTrafficEvent,
  createAnalyticsClient,
  createAnalyticsIngestHandler,
  createDashboardEventForwarder,
  createDashboardPaymentFactForwarder,
  createDashboardUsageCostForwarder,
  evaluateSessionQuality,
  forwardEventsToDashboard,
  forwardPaymentFactsToDashboard,
  forwardUsageCostsToDashboard,
  parseAckCounts,
  recordServerConversion,
  recordServerEvent,
  shouldLoadGa4,
  type DashboardPaymentFact,
} from '../analytics.js'
import {
  createDashboardEventForwarder as createForwarderFromIndex,
  createDashboardPaymentFactForwarder as createPaymentForwarderFromIndex,
  createDashboardUsageCostForwarder as createUsageForwarderFromIndex,
  forwardEventsToDashboard as forwardEventsFromIndex,
  forwardPaymentFactsToDashboard as forwardPaymentFromIndex,
  forwardUsageCostsToDashboard as forwardUsageFromIndex,
} from '../index.js'
import {
  createDashboardPaymentFactForwarder as createPaymentForwarderFromBilling,
  forwardPaymentFactsToDashboard as forwardPaymentFromBilling,
} from '../billing.js'
import {
  createDashboardUsageCostForwarder as createUsageForwarderFromUsage,
} from '../usage.js'
import {
  CronBudgetManager,
  rewriteAtAssetRequest,
  safeFetch,
  serveRangeResponse,
} from '../edge.js'

describe('@aisaaskit/kit/analytics: 5-layer anti-bot/QA filter, /e ingest, client & server events', () => {
  const tracking = defineTracking({
    events: {
      game_ready: {
        source: 'client',
        passive: true,
        properties: z.object({ slug: z.string() }),
        destinations: ['first_party'],
      },
      page_engaged: {
        source: 'client',
        passive: false,
        properties: z.object({ trigger: z.enum(['scroll', 'tap', 'key', 'time']) }),
        destinations: ['first_party'],
      },
      scan_completed: {
        source: 'server',
        passive: false,
        properties: z.object({ score: z.number() }),
        destinations: ['first_party', 'ga4'],
      },
    },
  })
  const artifacts = compileTrackingArtifacts(tracking)

  it('classifies all 5 anti-bot & QA layers accurately', () => {
    // Layer 1: visitor_id prefix exclusion (visitor- / ephemeral- / qa-)
    const l1 = classifyTrafficEvent({ visitorId: 'ephemeral-999' })
    expect(l1.traffic).toBe('internal')
    expect(l1.is_internal).toBe(true)
    expect(l1.suppressGa4).toBe(true)

    const l1Visitor = classifyTrafficEvent({ visitorId: 'visitor-abc' })
    expect(l1Visitor.traffic).toBe('human')
    expect(l1Visitor.is_internal).toBe(false)

    // Layer 2: QA utm_source + first_touch_utm_source
    const l2 = classifyTrafficEvent({
      visitorId: 'v_real_123',
      props: { first_touch_utm_source: 'qa' },
    })
    expect(l2.traffic).toBe('internal')
    expect(l2.is_internal).toBe(true)

    // Layer 3: Unforgeable edge request.cf internal ASN & cloud/crawler ASN
    const l3Internal = classifyTrafficEvent(
      { visitorId: 'v_real_123', cf: { country: 'US', asn: 64512, asOrganization: 'Office ISP' } },
      { internalAsns: [64512] },
    )
    expect(l3Internal.traffic).toBe('internal')

    const l3Bot = classifyTrafficEvent({
      visitorId: 'v_real_123',
      cf: { country: 'US', asn: 16509, asOrganization: 'Amazon.com, Inc. (AWS)' },
    })
    expect(l3Bot.traffic).toBe('bot')
    expect(l3Bot.is_internal).toBe(false)

    const l3AnonMcp = classifyTrafficEvent({
      visitorId: 'v_real_123',
      eventName: 'mcp_handshake',
      props: { auth_mode: 'anonymous' },
    })
    expect(l3AnonMcp.traffic).toBe('bot')
    expect(l3AnonMcp.is_internal).toBe(false)
    expect(l3AnonMcp.reasons).toContain('layer3_unauthenticated_mcp_handshake')

    const l3AuthMcp = classifyTrafficEvent({
      visitorId: 'v_real_123',
      eventName: 'mcp_handshake',
      props: { auth_mode: 'api_key' },
    })
    expect(l3AuthMcp.traffic).toBe('human')

    const l3HeadlessUa = classifyTrafficEvent({
      visitorId: 'v_real_123',
      eventName: 'page_view',
      headers: { 'user-agent': 'Mozilla/5.0 HeadlessChrome/131.0.0.0 Safari/537.36' },
    })
    expect(l3HeadlessUa.traffic).toBe('bot')
    expect(l3HeadlessUa.reasons).toContain('layer3_bot_user_agent')

    // Layer 4: <2s passive-only preview crawler detection
    const l4PreviewBot = evaluateSessionQuality(
      [
        { event_name: 'game_ready', occurred_at: '2026-12-19T12:00:00.000Z' },
        { event_name: 'game_ready', occurred_at: '2026-12-19T12:00:01.200Z' },
      ],
      artifacts.dashboardPassiveEvents,
    )
    expect(l4PreviewBot.traffic).toBe('bot')
    expect(l4PreviewBot.isPassivePreviewBot).toBe(true)
    expect(l4PreviewBot.isEngagedHuman).toBe(false)

    // Layer 5: Human session without page_engaged is NOT counted as engaged human; with page_engaged IS
    const l5NoEngage = evaluateSessionQuality(
      [
        { event_name: 'game_ready', occurred_at: '2026-12-19T12:00:00.000Z' },
        { event_name: 'game_ready', occurred_at: '2026-12-19T12:00:05.000Z' },
      ],
      artifacts.dashboardPassiveEvents,
    )
    expect(l5NoEngage.traffic).toBe('human')
    expect(l5NoEngage.isEngagedHuman).toBe(false)

    const l5Engaged = evaluateSessionQuality(
      [
        { event_name: 'game_ready', occurred_at: '2026-12-19T12:00:00.000Z' },
        { event_name: 'page_engaged', occurred_at: '2026-12-19T12:00:03.000Z' },
      ],
      artifacts.dashboardPassiveEvents,
    )
    expect(l5Engaged.traffic).toBe('human')
    expect(l5Engaged.isEngagedHuman).toBe(true)
  })

  it('handles first-party POST /e ingest, deduplication, client keepalive/sendBeacon, and server waitUntil', async () => {
    const persisted: unknown[] = []
    const handler = createAnalyticsIngestHandler({
      whitelist: artifacts.serverWhitelist,
      onAccept: (events) => {
        persisted.push(...events)
      },
    })

    const baseEvt = {
      event_id: 'evt-1',
      project_id: 'demo',
      env: 'production',
      event_name: 'page_engaged',
      occurred_at: '2026-12-19T12:00:00Z',
      actor_key: 'anon:v_human_1',
      visitor_id: 'v_human_1',
      path: '/',
      props: { trigger: 'scroll' },
    }

    const res1 = await handler(
      new Request('https://demo.example.com/e', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          events: [
            baseEvt,
            { ...baseEvt, event_id: 'evt-bad', event_name: 'unregistered_evt' },
          ],
        }),
      }),
      { country: 'US', asn: 7922, asOrganization: 'Comcast Cable' },
    )
    expect(res1.status).toBe(200)
    const ack1 = (await res1.json()) as {
      accepted: string[]
      duplicates: string[]
      rejected: Array<{ event_id: string }>
    }
    expect(ack1.accepted).toEqual(['evt-1'])
    expect(ack1.rejected.map((r) => r.event_id)).toEqual(['evt-bad'])
    expect(persisted).toHaveLength(1)

    // Duplicate event_id rejected as duplicate
    const res2 = await handler(
      new Request('https://demo.example.com/e', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(baseEvt),
      }),
    )
    const ack2 = (await res2.json()) as { duplicates: string[] }
    expect(ack2.duplicates).toEqual(['evt-1'])

    // Client transport: fetch(keepalive: true) when visible, sendBeacon when hidden
    let capturedInit: RequestInit | undefined
    let beaconCalled = false
    let visibility: DocumentVisibilityState = 'visible'

    const client = createAnalyticsClient({
      projectId: 'demo',
      env: 'production',
      actorKey: 'anon:v_human_1',
      visitorId: 'v_human_1',
      validator: artifacts.clientValidator,
      getVisibilityState: () => visibility,
      fetchImpl: async (_url, init) => {
        capturedInit = init
        return new Response('{}', { status: 200 })
      },
      sendBeaconImpl: () => {
        beaconCalled = true
        return true
      },
    })

    const t1 = await client.track('page_engaged', { trigger: 'tap' })
    expect(t1.transport).toBe('fetch')
    expect(capturedInit?.keepalive).toBe(true)

    visibility = 'hidden'
    const t2 = await client.track('page_engaged', { trigger: 'time' })
    expect(t2.transport).toBe('sendBeacon')
    expect(beaconCalled).toBe(true)

    // Non-browser server-side event writer via waitUntil
    const waitPromises: Promise<unknown>[] = []
    const serverWritten: string[] = []
    const srvRes = await recordServerEvent({
      whitelist: artifacts.serverWhitelist,
      projectId: 'demo',
      env: 'production',
      eventName: 'scan_completed',
      actorKey: 'user:u1',
      props: { score: 95 },
      sink: async (ev) => {
        serverWritten.push(ev.event_name)
      },
      waitUntil: (p) => waitPromises.push(p),
    })
    expect(srvRes.ok).toBe(true)
    await Promise.all(waitPromises)
    expect(serverWritten).toEqual(['scan_completed'])

    // GA4 suppression checks
    expect(shouldLoadGa4({ path: '/tool', env: 'production' })).toBe(true)
    expect(shouldLoadGa4({ path: '/r/secret-token', env: 'production' })).toBe(false)
    expect(shouldLoadGa4({ path: '/tool', env: 'production', isKidsPage: true })).toBe(false)
    expect(shouldLoadGa4({ path: '/tool', env: 'production', gpcEnabled: true })).toBe(false)
    expect(shouldLoadGa4({ path: '/tool', env: 'sandbox' })).toBe(false)
  })

  it('forwards events in chunks (>100 -> 100 + 5), retries HTTP 503, never throws on failure, and supports ctx.waitUntil', async () => {
    expect(forwardEventsFromIndex).toBe(forwardEventsToDashboard)
    expect(createForwarderFromIndex).toBe(createDashboardEventForwarder)

    const makeEvents = (count: number): FirstPartyEvent[] =>
      Array.from({ length: count }, (_, idx) => ({
        event_id: `evt_${idx + 1}`,
        project_id: 'demo',
        env: 'production',
        event_name: 'page_view',
        occurred_at: '2026-12-20T12:00:00.000Z',
        actor_key: `anon:v_${idx + 1}`,
        visitor_id: `v_${idx + 1}`,
        session_id: `sess_${idx + 1}`,
        path: '/',
        is_internal: false,
        traffic: 'human',
        schema_version: '1.0.0',
        props: { device_class: 'desktop' },
      }))

    // 1. Chunking 105 events -> 2 chunks (100 + 5) and resolves URL from baseUrl + projectId + env
    const sentChunks: Array<{ url: string; auth: string | null; count: number }> = []
    const chunkRes = await forwardEventsToDashboard(makeEvents(105), {
      baseUrl: 'https://console.example.test/',
      projectId: 'demo',
      env: 'production',
      token: 'tok_secret_1',
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers)
        const parsed = JSON.parse(String(init?.body)) as { events: FirstPartyEvent[] }
        sentChunks.push({
          url: String(url),
          auth: headers.get('authorization'),
          count: parsed.events.length,
        })
        return new Response(
          JSON.stringify({
            accepted: parsed.events.map((e) => e.event_id),
            duplicates: [],
            rejected: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    expect(chunkRes).toEqual({
      ok: true,
      attempted: 105,
      queued: 0,
      accepted: 105,
      duplicates: 0,
      rejected: 0,
      unconfirmed: 0,
      chunksSent: 2,
      failedChunks: 0,
      errors: [],
    })
    expect(sentChunks).toEqual([
      {
        url: 'https://console.example.test/v1/projects/demo/environments/production/events/batch',
        auth: 'Bearer tok_secret_1',
        count: 100,
      },
      {
        url: 'https://console.example.test/v1/projects/demo/environments/production/events/batch',
        auth: 'Bearer tok_secret_1',
        count: 5,
      },
    ])

    // 2. Retries HTTP 503 then succeeds
    let retryAttempts = 0
    const retryRes = await forwardEventsToDashboard(makeEvents(3), {
      ingestUrl: 'https://console.example.test/v1/projects/demo/environments/sandbox/events/batch',
      token: 'tok_secret_2',
      maxRetries: 1,
      fetchImpl: async () => {
        retryAttempts += 1
        if (retryAttempts === 1) {
          return new Response('Service Unavailable', { status: 503 })
        }
        return new Response(
          JSON.stringify({ accepted: ['evt_1', 'evt_2'], duplicates: ['evt_3'], rejected: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    expect(retryAttempts).toBe(2)
    expect(retryRes).toEqual({
      ok: true,
      attempted: 3,
      queued: 0,
      accepted: 2,
      duplicates: 1,
      rejected: 0,
      unconfirmed: 0,
      chunksSent: 1,
      failedChunks: 0,
      errors: [],
    })

    // 3. Non-throwing failure reporting (network errors + onError hook)
    const onError = vi.fn(() => {
      throw new Error('onError threw too')
    })
    const failRes = await forwardEventsToDashboard(makeEvents(2), {
      ingestUrl: 'https://console.example.test/v1/projects/demo/environments/production/events/batch',
      token: 'tok_secret_3',
      maxRetries: 1,
      onError,
      fetchImpl: async () => {
        throw new Error('ECONNRESET')
      },
    })
    expect(failRes.ok).toBe(false)
    expect(failRes.attempted).toBe(2)
    expect(failRes.chunksSent).toBe(0)
    expect(failRes.failedChunks).toBe(1)
    expect(failRes.errors).toHaveLength(1)
    expect(failRes.errors[0]).toContain('ECONNRESET')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 0)

    // 4. createDashboardEventForwarder.forwardInBackground wires into ctx.waitUntil and falls back cleanly
    const waited: Promise<unknown>[] = []
    const forwarder = createDashboardEventForwarder({
      baseUrl: 'https://console.example.test',
      projectId: 'demo',
      env: 'production',
      token: 'tok_secret_4',
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as { events: FirstPartyEvent[] }
        return new Response(
          JSON.stringify({
            accepted: parsed.events.map((e) => e.event_id),
            duplicates: [],
            rejected: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const bgPromise = forwarder.forwardInBackground(
      { waitUntil: (p) => waited.push(p) },
      makeEvents(4),
    )
    expect(waited).toHaveLength(1)
    const bgRes = await bgPromise
    expect(bgRes.ok).toBe(true)
    expect(bgRes.accepted).toBe(4)

    // Fallback when ctx?.waitUntil is absent
    const fallbackRes = await forwarder.forwardInBackground(undefined, makeEvents(2))
    expect(fallbackRes.ok).toBe(true)
    expect(fallbackRes.accepted).toBe(2)
  })

  it('supports serviceBinding in event forwarder and forwards UsageCostRecord batches via createDashboardUsageCostForwarder', async () => {
    expect(createUsageForwarderFromIndex).toBe(createDashboardUsageCostForwarder)
    expect(forwardUsageFromIndex).toBe(forwardUsageCostsToDashboard)
    expect(createUsageForwarderFromUsage).toBe(createDashboardUsageCostForwarder)

    // 1. classifyTrafficEvent detects ?qa=1 and ?qa=true
    const qa1 = classifyTrafficEvent({
      visitorId: 'v_human_1',
      url: 'https://demo-sandbox.workers.dev/e?qa=1',
    })
    expect(qa1.is_internal).toBe(true)
    expect(qa1.traffic).toBe('internal')

    const qaTrue = classifyTrafficEvent({
      visitorId: 'v_human_1',
      url: 'https://demo-sandbox.workers.dev/e?qa=true',
    })
    expect(qaTrue.is_internal).toBe(true)
    expect(qaTrue.traffic).toBe('internal')

    // 2. Event forwarder routes through Cloudflare Service Binding without baseUrl (Error 1042 safe)
    const eventBindingCalls: Array<{ url: string; auth: string | null; count: number }> = []
    const eventBinding = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        const parsed = JSON.parse(String(init?.body)) as { events: FirstPartyEvent[] }
        eventBindingCalls.push({
          url: String(input),
          auth: headers.get('authorization'),
          count: parsed.events.length,
        })
        return new Response(
          JSON.stringify({ accepted: parsed.events.map((e) => e.event_id), duplicates: [], rejected: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    }
    const eventFwd = createDashboardEventForwarder({
      projectId: 'demo',
      env: 'sandbox',
      token: 'tok_sb_evt',
      serviceBinding: eventBinding,
    })
    const evRes = await eventFwd.forward([
      {
        event_id: 'evt_sb_1',
        project_id: 'demo',
        env: 'sandbox',
        event_name: 'page_view',
        occurred_at: '2026-12-20T12:00:00.000Z',
        actor_key: 'anon:v_1',
        visitor_id: 'v_1',
        path: '/',
        is_internal: false,
        traffic: 'human',
        schema_version: '1.0.0',
        props: {},
      },
    ])
    expect(evRes.ok).toBe(true)
    expect(evRes.accepted).toBe(1)
    expect(eventBindingCalls).toEqual([
      {
        url: 'https://dashboard.internal/v1/projects/demo/environments/sandbox/events/batch',
        auth: 'Bearer tok_sb_evt',
        count: 1,
      },
    ])

    // 3. UsageCostRecord forwarder targets /v1/projects/:id/environments/:env/usage-costs/batch with { records }
    const makeRecords = (n: number): UsageCostRecord[] =>
      Array.from({ length: n }, (_, idx) => ({
        project_id: 'demo',
        env: 'sandbox',
        operation_id: `op_${idx + 1}`,
        attempt_id: `att_${idx + 1}`,
        actor_key: 'anon:v_1',
        feature: 'analyze',
        provider: 'openrouter',
        model: 'google/gemini-2.5-flash',
        tokens_in: 400,
        tokens_out: 150,
        cost_usd: 0.0005,
        latency_ms: 420,
        schema_ok: true,
        guardrail_passed: true,
        occurred_at: '2026-12-20T12:00:00.000Z',
      }))

    const usageCalls: Array<{ url: string; auth: string | null; count: number }> = []
    let usageAttempt = 0
    const usageBinding = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        usageAttempt++
        if (usageAttempt === 1) {
          return new Response('busy', { status: 503 })
        }
        const headers = new Headers(init?.headers)
        const parsed = JSON.parse(String(init?.body)) as { records: UsageCostRecord[] }
        usageCalls.push({
          url: String(input),
          auth: headers.get('authorization'),
          count: parsed.records.length,
        })
        return new Response(
          JSON.stringify({ accepted: parsed.records.length, duplicates: 0, rejected: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    }

    const waited: Promise<unknown>[] = []
    const usageFwd = createDashboardUsageCostForwarder({
      projectId: 'demo',
      env: 'sandbox',
      token: 'tok_sb_usage',
      serviceBinding: usageBinding,
      maxRetries: 1,
    })

    const usageRes = await usageFwd.forwardInBackground(
      { waitUntil: (p) => waited.push(p) },
      makeRecords(3),
    )
    expect(waited).toHaveLength(1)
    expect(usageAttempt).toBe(2)
    expect(usageRes).toEqual({
      ok: true,
      attempted: 3,
      queued: 0,
      accepted: 3,
      duplicates: 0,
      rejected: 0,
      unconfirmed: 0,
      chunksSent: 1,
      failedChunks: 0,
      errors: [],
    })
    expect(usageCalls).toEqual([
      {
        url: 'https://dashboard.internal/v1/projects/demo/environments/sandbox/usage-costs/batch',
        auth: 'Bearer tok_sb_usage',
        count: 3,
      },
    ])
  })
})

describe('@aisaaskit/kit/edge: safeFetch SSRF, 206 Range, @->%40, CronBudgetManager', () => {
  it('blocks private, loopback, metadata IPs, DNS rebinding, and SSRF redirect hops', async () => {
    const blockedUrls = [
      'http://127.0.0.1/admin',
      'http://localhost:8787/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/internal',
      'http://172.16.5.1/secret',
      'http://192.168.1.1/router',
      'http://100.100.100.200/latest/meta-data/',
      'http://[::1]/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'file:///etc/passwd',
    ]

    for (const url of blockedUrls) {
      await expect(
        safeFetch(url, {}, { fetchImpl: async () => new Response('should not run') }),
      ).rejects.toThrow(/Blocked|SSRF/)
    }

    // Blocks DNS rebinding resolving to private IP
    await expect(
      safeFetch(
        'https://evil.example.com/',
        {},
        {
          resolveHost: async () => ['10.20.30.40'],
          fetchImpl: async () => new Response('nope'),
        },
      ),
    ).rejects.toThrow(/resolved to blocked/)

    // Blocks SSRF on redirect hop (public URL -> 302 -> cloud metadata IP)
    let calls = 0
    await expect(
      safeFetch(
        'https://public.example.com/start',
        {},
        {
          fetchImpl: async () => {
            calls++
            return new Response(null, {
              status: 302,
              headers: { location: 'http://169.254.169.254/latest/meta-data/' },
            })
          },
        },
      ),
    ).rejects.toThrow(/Blocked private\/loopback\/metadata IP/)
    expect(calls).toBe(1)

    // Allows safe public redirect chain
    const okRes = await safeFetch(
      'https://public.example.com/a',
      {},
      {
        fetchImpl: async (url) => {
          if (String(url).endsWith('/a')) {
            return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/b' } })
          }
          return new Response('safe-body', { status: 200 })
        },
      },
    )
    expect(okRes.status).toBe(200)
    expect(await okRes.text()).toBe('safe-body')
  })

  it('serves HTTP 206 Partial Content byte slices for .mp4 and handles 416/200', async () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])

    const partial = serveRangeResponse(bytes, 'bytes=2-5')
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(partial.headers.get('content-length')).toBe('4')
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(new Uint8Array([2, 3, 4, 5]))

    const suffix = serveRangeResponse(bytes, 'bytes=-3')
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('content-range')).toBe('bytes 7-9/10')

    const invalid = serveRangeResponse(bytes, 'bytes=50-60')
    expect(invalid.status).toBe(416)
    expect(invalid.headers.get('content-range')).toBe('bytes */10')
  })

  it('rewrites @ in static asset paths to %40 to prevent 307 redirects', () => {
    const req = new Request('https://site.example.com/assets/hero@2x.webp?v=1')
    const rewritten = rewriteAtAssetRequest(req)
    expect(rewritten.url).toBe('https://site.example.com/assets/hero%402x.webp?v=1')

    const normal = new Request('https://site.example.com/assets/hero.webp')
    expect(rewriteAtAssetRequest(normal)).toBe(normal)
  })

  it('enforces priority budget limits in CronBudgetManager', async () => {
    const mgr = new CronBudgetManager({ maxSubrequests: 10, maxStatements: 10 })
    const order: string[] = []

    const report = await mgr.runTasks([
      {
        id: 'low-priority-heavy',
        priority: 30,
        estimatedSubrequests: 6,
        estimatedStatements: 2,
        run: async (b) => {
          b.consumeSubrequest(6)
          order.push('low-priority-heavy')
        },
      },
      {
        id: 'p0-reconcile',
        priority: 1,
        estimatedSubrequests: 5,
        estimatedStatements: 4,
        run: async (b) => {
          b.consumeSubrequest(5)
          b.consumeStatement(4)
          order.push('p0-reconcile')
        },
      },
      {
        id: 'p1-cleanup',
        priority: 10,
        estimatedSubrequests: 4,
        estimatedStatements: 3,
        run: async (b) => {
          b.consumeSubrequest(4)
          b.consumeStatement(3)
          order.push('p1-cleanup')
        },
      },
    ])

    expect(order).toEqual(['p0-reconcile', 'p1-cleanup'])
    expect(report.executed).toEqual(['p0-reconcile', 'p1-cleanup'])
    expect(report.deferred.map((d) => d.id)).toEqual(['low-priority-heavy'])
    expect(report.usedSubrequests).toBe(9)
    expect(report.remainingSubrequests).toBe(1)
  })

  it('forwards payment facts via createDashboardPaymentFactForwarder with serviceBinding, retries, and waitUntil', async () => {
    expect(createPaymentForwarderFromIndex).toBe(createDashboardPaymentFactForwarder)
    expect(forwardPaymentFromIndex).toBe(forwardPaymentFactsToDashboard)
    expect(createPaymentForwarderFromBilling).toBe(createDashboardPaymentFactForwarder)
    expect(forwardPaymentFromBilling).toBe(forwardPaymentFactsToDashboard)

    const sampleFacts: DashboardPaymentFact[] = [
      {
        provider: 'paddle',
        event_id: 'evt_pay_1',
        order_id: 'ord_1',
        subscription_id: 'sub_1',
        actor_key: 'user:u1',
        fact_type: 'subscription_charge',
        billing_interval: 'month',
        period_months: 1,
        gross_usd: 19,
        fee_usd: 1.05,
        currency: 'USD',
        status: 'settled',
        occurred_at: '2026-12-20T12:00:00.000Z',
      },
      {
        provider: 'stripe',
        event_id: 'evt_pay_2',
        order_id: 'ord_2',
        actor_key: 'user:u2',
        fact_type: 'one_time_charge',
        billing_interval: 'one_time',
        gross_usd: 49,
        currency: 'USD',
        status: 'paid',
        occurred_at: '2026-12-20T12:05:00.000Z',
      },
    ]

    const calls: Array<{ url: string; auth: string | null; body: { facts: DashboardPaymentFact[] } }> = []
    let attempt = 0
    const serviceBinding = {
      async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        attempt++
        const url = String(input)
        const headers = new Headers(init?.headers)
        const body = JSON.parse(String(init?.body ?? '{}')) as { facts: DashboardPaymentFact[] }
        calls.push({ url, auth: headers.get('authorization'), body })
        if (attempt === 1) {
          return new Response('temporary overload', { status: 503 })
        }
        return new Response(
          JSON.stringify({ accepted: ['evt_pay_1'], duplicates: ['evt_pay_2'] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    }

    const forwarder = createDashboardPaymentFactForwarder({
      projectId: 'my-saas',
      env: 'sandbox',
      token: 'tok_pay_secret',
      serviceBinding,
      maxRetries: 1,
    })

    const waitUntilPromises: Promise<unknown>[] = []
    const res = await forwarder.forwardInBackground(
      { waitUntil: (p) => waitUntilPromises.push(p) },
      sampleFacts,
    )

    expect(waitUntilPromises).toHaveLength(1)
    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe(
      'https://dashboard.internal/v1/projects/my-saas/environments/sandbox/billing/facts',
    )
    expect(calls[0].auth).toBe('Bearer tok_pay_secret')
    expect(calls[0].body.facts).toHaveLength(2)
    expect(res).toMatchObject({
      ok: true,
      attempted: 2,
      queued: 0,
      accepted: 1,
      duplicates: 1,
      rejected: 0,
      unconfirmed: 0,
      chunksSent: 1,
      failedChunks: 0,
    })
  })

  it('P0-05 & P0-06: enforces strict JSON business-receipt acks (200 HTML, empty, bad counts, rejected, partial, queued, 429) and blocks unvalidated envs', async () => {
    const sampleFact: DashboardPaymentFact = {
      provider: 'paddle',
      event_id: 'evt_p005_1',
      actor_key: 'user:u1',
      fact_type: 'one_time_charge',
      plan_mode: 'one_time',
      billing_interval: 'one_time',
      gross_minor: 4900,
      gross_usd: 49,
      currency: 'USD',
      status: 'paid',
      occurred_at: '2026-12-27T00:00:00.000Z',
    }
    const makeEvents = (ids: string[]): FirstPartyEvent[] =>
      ids.map((id) => ({
        event_id: id,
        project_id: 'demo',
        env: 'production',
        event_name: 'page_view',
        occurred_at: '2026-12-27T00:00:00.000Z',
        actor_key: 'anon:v1',
        visitor_id: 'v1',
        path: '/',
        is_internal: false,
        traffic: 'human',
        schema_version: '1.0.0',
        props: {},
      }))

    // 1. Direct parseAckCounts strict checks
    expect(parseAckCounts(null, 2)).toMatchObject({ valid: false, accepted: 0, unconfirmed: 2 })
    expect(parseAckCounts({ ok: true }, 2)).toMatchObject({
      valid: false,
      accepted: 0,
      unconfirmed: 2,
      reason: 'missing_ack_counts',
    })
    expect(parseAckCounts({ accepted: 5, duplicates: 0, rejected: 0 }, 2)).toMatchObject({
      valid: false,
      accepted: 0,
      unconfirmed: 2,
    })
    expect(parseAckCounts({ accepted: -1 }, 1)).toMatchObject({ valid: false, accepted: 0, unconfirmed: 1 })
    expect(parseAckCounts({ queued: 2 }, 2)).toMatchObject({
      valid: true,
      queued: 2,
      accepted: 0,
      unconfirmed: 0,
    })

    // 2. Payment-fact forwarder receiving HTTP 200 HTML MUST return ok: false, unconfirmed: 1, accepted: 0!
    const htmlPayRes = await forwardPaymentFactsToDashboard([sampleFact], {
      ingestUrl: 'https://dash.example.test/billing/facts',
      token: 'tok',
      maxRetries: 0,
      fetchImpl: async () =>
        new Response('<!doctype html><html><body>Access Login</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    })
    expect(htmlPayRes).toMatchObject({
      ok: false,
      attempted: 1,
      queued: 0,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: 1,
      chunksSent: 0,
      failedChunks: 1,
      unconfirmedIds: ['evt_p005_1'],
    })

    // 3. HTTP 200 empty body & unparseable JSON & `{ ok: true }` without counts -> all ok: false, unconfirmed: batchSize, accepted: 0
    for (const [label, resFactory] of [
      ['empty body', () => new Response('', { status: 200 })],
      ['malformed json', () => new Response('{not-json', { status: 200, headers: { 'content-type': 'application/json' } })],
      ['missing counts {ok:true}', () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })],
      ['impossible count 5 for batch 2', () => new Response(JSON.stringify({ accepted: 5 }), { status: 200, headers: { 'content-type': 'application/json' } })],
    ] as const) {
      const r = await forwardEventsToDashboard(makeEvents(['e1', 'e2']), {
        ingestUrl: 'https://dash.example.test/events/batch',
        token: 'tok',
        maxRetries: 0,
        fetchImpl: async () => resFactory(),
      })
      expect(r.ok, `${label} must set ok=false`).toBe(false)
      expect(r.accepted, `${label} must set accepted=0`).toBe(0)
      expect(r.unconfirmed, `${label} must set unconfirmed=2`).toBe(2)
      expect(r.failedChunks, `${label} must mark failedChunks=1`).toBe(1)
    }

    // 4. Explicit rejected item (`rejected: 1`) MUST return ok: false!
    const rejRes = await forwardEventsToDashboard(makeEvents(['e_rej_1']), {
      ingestUrl: 'https://dash.example.test/events/batch',
      token: 'tok',
      maxRetries: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify({ accepted: 0, duplicates: 0, rejected: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
    expect(rejRes).toMatchObject({
      ok: false,
      attempted: 1,
      accepted: 0,
      duplicates: 0,
      rejected: 1,
      unconfirmed: 0,
    })

    // 5. Partial acceptance (1 accepted, 1 rejected, 1 unaccounted -> unconfirmed=1, ok=false, exact IDs)
    const partialRes = await forwardEventsToDashboard(makeEvents(['e1', 'e2', 'e3']), {
      ingestUrl: 'https://dash.example.test/events/batch',
      token: 'tok',
      maxRetries: 0,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            accepted: ['e1'],
            duplicates: [],
            rejected: [{ event_id: 'e2', reason: 'invalid_schema' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })
    expect(partialRes).toMatchObject({
      ok: false,
      attempted: 3,
      accepted: 1,
      duplicates: 0,
      rejected: 1,
      unconfirmed: 1,
      rejectedIds: ['e2'],
      unconfirmedIds: ['e3'],
    })

    // 6. Queued receipt distinguishes queued from accepted
    const queuedRes = await forwardEventsToDashboard(makeEvents(['eq1', 'eq2']), {
      ingestUrl: 'https://dash.example.test/events/batch',
      token: 'tok',
      maxRetries: 0,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ queued: 2, accepted: 0, duplicates: 0, rejected: 0 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })
    expect(queuedRes).toMatchObject({
      ok: true,
      queued: 2,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: 0,
    })

    // 7. HTTP 429 retry recovers cleanly
    let rateAttempts = 0
    const rateRes = await forwardPaymentFactsToDashboard([sampleFact], {
      ingestUrl: 'https://dash.example.test/billing/facts',
      token: 'tok',
      maxRetries: 1,
      fetchImpl: async () => {
        rateAttempts += 1
        if (rateAttempts === 1) return new Response('Too Many Requests', { status: 429 })
        return new Response(JSON.stringify({ accepted: ['evt_p005_1'], duplicates: [], rejected: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    expect(rateAttempts).toBe(2)
    expect(rateRes.ok).toBe(true)
    expect(rateRes.accepted).toBe(1)

    // 8. P0-06 forwarder env guard: missing/invalid env or remote local env makes 0 fetch calls
    const blockedFetch = vi.fn(async () => new Response('should not run', { status: 200 }))
    const missingEnvRes = await forwardPaymentFactsToDashboard([sampleFact], {
      baseUrl: 'https://dash.example.test',
      projectId: 'demo',
      token: 'tok',
      fetchImpl: blockedFetch,
    })
    expect(missingEnvRes.ok).toBe(false)
    expect(missingEnvRes.unconfirmed).toBe(1)
    expect(blockedFetch).not.toHaveBeenCalled()

    const localRemoteRes = await forwardEventsToDashboard(makeEvents(['eloc1']), {
      baseUrl: 'https://dash.example.test',
      projectId: 'demo',
      env: 'local',
      token: 'tok',
      fetchImpl: blockedFetch,
    })
    expect(localRemoteRes.ok).toBe(false)
    expect(localRemoteRes.unconfirmed).toBe(1)
    expect(blockedFetch).not.toHaveBeenCalled()
  })

  it('aligns queued ACK confirmation, tracks queuedIds in partial chunks, and rejects non-ID array elements', async () => {
    const makeEvents = (ids: string[]): FirstPartyEvent[] =>
      ids.map((id) => ({
        event_id: id,
        event_name: 'page_view',
        occurred_at: '2026-12-27T00:00:00.000Z',
        actor_key: 'anon:v1',
        visitor_id: 'v1',
        path: '/',
        is_internal: false,
        traffic: 'human',
        schema_version: '1.0.0',
        props: {},
      }))

    // 1. recordServerConversion treats { queued: 1 } as confirmed delivery and records dedup
    const dedupStore = new Set<string>()
    let forwardCalls = 0
    const queuedForwarder = createDashboardEventForwarder({
      ingestUrl: 'https://dash.example.test/events/batch',
      token: 'tok',
      maxRetries: 0,
      fetchImpl: async () => {
        forwardCalls += 1
        return new Response(JSON.stringify({ queued: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })

    const firstConv = await recordServerConversion({
      projectId: 'demo',
      env: 'sandbox',
      actorKey: 'user:queued_1',
      eventName: 'checkout_completed',
      visitorId: 'v_queued_1',
      path: '/billing',
      idempotencyKey: 'order:queued_1',
      dedupStore,
      forwarder: queuedForwarder,
    })
    expect(firstConv.ok).toBe(true)
    expect(firstConv.confirmed).toBe(true)
    expect(firstConv.forwardResult?.queued).toBe(1)
    expect(firstConv.deduplicated).toBe(false)
    expect(forwardCalls).toBe(1)

    const secondConv = await recordServerConversion({
      projectId: 'demo',
      env: 'sandbox',
      actorKey: 'user:queued_1',
      eventName: 'checkout_completed',
      visitorId: 'v_queued_1',
      path: '/billing',
      idempotencyKey: 'order:queued_1',
      dedupStore,
      forwarder: queuedForwarder,
    })
    expect(secondConv.deduplicated).toBe(true)
    expect(forwardCalls).toBe(1)

    // 2. parseAckCounts exposes queuedIds and partial { queued: ['e1'] } on 2-event chunk only flags ['e2']
    const parsedQueued = parseAckCounts({ queued: ['e1'] }, 2)
    expect(parsedQueued).toMatchObject({
      valid: true,
      queued: 1,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: 1,
      queuedIds: ['e1'],
    })

    const partialQueuedRes = await forwardEventsToDashboard(makeEvents(['e1', 'e2']), {
      ingestUrl: 'https://dash.example.test/events/batch',
      token: 'tok',
      maxRetries: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify({ queued: ['e1'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
    expect(partialQueuedRes).toMatchObject({
      ok: false,
      attempted: 2,
      queued: 1,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      unconfirmed: 1,
      unconfirmedIds: ['e2'],
    })

    // 3. Strict array ID validation rejects malformed elements instead of trusting val.length
    for (const malformed of [
      { accepted: [null, 123] },
      { queued: ['e1', ''] },
      { duplicates: [{}] },
      { rejected: [42] },
      { accepted: ['e1', undefined] },
    ]) {
      expect(parseAckCounts(malformed, 2)).toMatchObject({
        valid: false,
        queued: 0,
        accepted: 0,
        duplicates: 0,
        rejected: 0,
        unconfirmed: 2,
        reason: 'malformed_ack_counts',
      })
    }

    const malformedRes = await forwardEventsToDashboard(makeEvents(['e1', 'e2']), {
      ingestUrl: 'https://dash.example.test/events/batch',
      token: 'tok',
      maxRetries: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify({ accepted: [null, 123] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
    expect(malformedRes).toMatchObject({
      ok: false,
      attempted: 2,
      queued: 0,
      accepted: 0,
      unconfirmed: 2,
      failedChunks: 1,
      unconfirmedIds: ['e1', 'e2'],
    })
  })
})
