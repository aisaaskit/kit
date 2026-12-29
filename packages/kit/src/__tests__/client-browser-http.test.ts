import { describe, expect, it, vi } from 'vitest'
import { AisaasError, defineAction } from '@aisaaskit/core'
import { z } from 'zod'
import { createBrowserTracker, detectDeviceClass } from '../browser.js'
import { detectDeviceClass as detectDeviceClassFromIndex } from '../index.js'
import { createActionClient } from '../client.js'
import { IdempotencyStore } from '../db.js'
import {
  createFetchActionHandler,
  createHonoActionRoute,
  createNextRouteHandler,
  createSseResponse,
} from '../http.js'

const echoAction = defineAction({
  name: 'echoMessage',
  summary: 'Echoes text back with length',
  input: z.object({ text: z.string().min(1) }),
  output: z.object({ echoed: z.string(), length: z.number().int() }),
  effect: 'write',
  auth: 'public',
  idempotency: 'optional',
  expose: { http: 'POST /api/echo', mcp: true },
  async handler(ctx, input) {
    return ctx.done({ echoed: input.text, length: input.text.length })
  },
})

const getStatusAction = defineAction({
  name: 'getStatus',
  summary: 'Reads status for a given id',
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ id: z.string(), status: z.string() }),
  effect: 'read',
  auth: 'public',
  expose: { http: 'GET /api/status' },
  async handler(ctx, input) {
    return ctx.done({ id: input.id, status: 'ready' })
  },
})

const adminAction = defineAction({
  name: 'adminPurge',
  summary: 'Admin-only action requiring idempotency',
  input: z.object({ target: z.string().min(1) }),
  output: z.object({ purged: z.string() }),
  effect: 'write',
  auth: 'admin',
  idempotency: 'required',
  expose: { http: 'POST /api/admin/purge' },
  async handler(ctx, input) {
    return ctx.done({ purged: input.target })
  },
})

describe('@aisaaskit/kit/client — transient retry & SSE streaming', () => {
  it('retries 503 for POST with idempotencyKey and for GET, but never retries POST without idempotencyKey', async () => {
    let postIdemAttempts = 0
    const fetchForPostIdem: typeof fetch = async () => {
      postIdemAttempts++
      if (postIdemAttempts < 3) {
        return new Response(JSON.stringify({ code: 'CIRCUIT_OPEN', message: 'busy' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({ ok: true, terminal: 'done', data: { echoed: 'hi', length: 2 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const client = createActionClient({
      baseUrl: 'https://api.example.com',
      fetchImpl: fetchForPostIdem,
      retry: { maxRetries: 3, baseDelayMs: 1 },
    })

    const res = await client.call(echoAction, { text: 'hi' }, { idempotencyKey: 'idem-503' })
    expect(postIdemAttempts).toBe(3)
    expect(res.data).toEqual({ echoed: 'hi', length: 2 })

    // POST without idempotencyKey does NOT retry
    let unsafeAttempts = 0
    const unsafeClient = createActionClient({
      baseUrl: 'https://api.example.com',
      fetchImpl: async () => {
        unsafeAttempts++
        return new Response(JSON.stringify({ code: 'INTERNAL_ERROR', message: 'down' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      },
      retry: { maxRetries: 3, baseDelayMs: 1 },
    })
    await expect(unsafeClient.call(echoAction, { text: 'hi' })).rejects.toBeInstanceOf(AisaasError)
    expect(unsafeAttempts).toBe(1)

    // GET retries automatically without idempotencyKey
    let getAttempts = 0
    const getClient = createActionClient({
      baseUrl: 'https://api.example.com',
      fetchImpl: async () => {
        getAttempts++
        if (getAttempts === 1) {
          return new Response(JSON.stringify({ message: 'gateway' }), { status: 502 })
        }
        return new Response(
          JSON.stringify({ ok: true, terminal: 'done', data: { id: 'abc', status: 'ready' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
      retry: { maxRetries: 2, baseDelayMs: 1 },
    })
    const getRes = await getClient.call(getStatusAction, { id: 'abc' })
    expect(getAttempts).toBe(2)
    expect(getRes.data.status).toBe('ready')
  })

  it('streams SSE frames from createSseResponse with JSON parsing, chunk splitting, [DONE], and AbortSignal', async () => {
    // 1. End-to-end with createSseResponse
    const sseClient = createActionClient({
      baseUrl: 'https://api.example.com',
      fetchImpl: async () =>
        createSseResponse(async (writer) => {
          writer.comment('keepalive')
          writer.send({ delta: 'Hello' }, 'token', '1')
          writer.send({ delta: ' world' }, 'token', '2')
          writer.send('plain-text-frame', 'note')
          writer.done()
        }),
    })

    const frames = []
    for await (const frame of sseClient.stream<{ delta: string } | string>('POST /api/chat', {
      prompt: 'hi',
    })) {
      frames.push(frame)
    }

    expect(frames).toHaveLength(3)
    expect(frames[0]).toEqual({ event: 'token', id: '1', data: { delta: 'Hello' }, raw: '{"delta":"Hello"}' })
    expect(frames[1]).toEqual({ event: 'token', id: '2', data: { delta: ' world' }, raw: '{"delta":" world"}' })
    expect(frames[2]).toEqual({ event: 'note', data: 'plain-text-frame', raw: 'plain-text-frame' })

    // 2. Handles arbitrary mid-frame byte chunk splits and stops on [DONE]
    const encoder = new TextEncoder()
    const splitStreamClient = createActionClient({
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('event: chunk\nda'))
              controller.enqueue(encoder.encode('ta: {"n":1}\n\ndata: {"n":2}\n'))
              controller.enqueue(encoder.encode('\ndata: [DONE]\n\ndata: {"n":3}\n\n'))
              controller.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    })

    const splitFrames = []
    for await (const f of splitStreamClient.stream<{ n: number }>('/api/stream')) {
      splitFrames.push(f)
    }
    expect(splitFrames.map((f) => f.data)).toEqual([{ n: 1 }, { n: 2 }])

    // 3. AbortSignal halts iteration cleanly
    const ac = new AbortController()
    const abortClient = createActionClient({
      fetchImpl: async () =>
        createSseResponse(async (writer) => {
          writer.send({ step: 1 })
          writer.send({ step: 2 })
          writer.send({ step: 3 })
        }),
    })
    const seen: unknown[] = []
    for await (const frame of abortClient.stream('/api/stream', undefined, { signal: ac.signal })) {
      seen.push(frame.data)
      ac.abort()
    }
    expect(seen).toEqual([{ step: 1 }])
  })
})

describe('@aisaaskit/kit/browser — zero-dependency browser telemetry tracker', () => {
  it('persists visitorId & first_touch_utm_source, extracts UTM, deduplicates event_id, and flushes batches', async () => {
    const storeMap = new Map<string, string>()
    const storage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: (k) => storeMap.get(k) ?? null,
      setItem: (k, v) => {
        storeMap.set(k, v)
      },
    }

    const fetchBatches: Array<{ events: Array<Record<string, unknown>> }> = []
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      fetchBatches.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ accepted: [] }), { status: 200 })
    }) as unknown as typeof fetch

    const beaconPayloads: string[] = []
    const sendBeaconImpl = vi.fn((_url: string, data: string) => {
      beaconPayloads.push(data)
      return true
    })

    const tracker1 = createBrowserTracker({
      endpoint: '/e',
      projectId: 'demo-tool',
      env: 'production',
      flushIntervalMs: 0,
      maxBatchSize: 2,
      storage,
      locationHref:
        'https://demo.example.com/pricing?utm_source=google&utm_medium=cpc&utm_campaign=launch',
      fetchImpl,
      sendBeaconImpl,
    })

    const ev1 = tracker1.pageView()
    expect(ev1?.event_name).toBe('page_view')
    expect(ev1?.path).toBe('/pricing')
    expect(ev1?.utm_source).toBe('google')
    expect(ev1?.first_touch_utm_source).toBe('google')
    expect(ev1?.props.utm_medium).toBe('cpc')
    expect(ev1?.props.utm_campaign).toBe('launch')

    // Deduplicate explicit eventId
    const ev2 = tracker1.track('cta_clicked', { slot: 'hero' }, { eventId: 'evt_fixed_1' })
    const ev2Dup = tracker1.track('cta_clicked', { slot: 'hero' }, { eventId: 'evt_fixed_1' })
    expect(ev2).not.toBeNull()
    expect(ev2Dup).toBeNull()

    // maxBatchSize=2 triggered automatic fetch flush
    await Promise.resolve()
    expect(fetchBatches).toHaveLength(1)
    expect(fetchBatches[0].events).toHaveLength(2)

    // Remaining event flushed via sendBeacon on destroy()
    tracker1.track('tool_run', { mode: 'quick' })
    const destroyRes = await tracker1.destroy()
    expect(destroyRes.transport).toBe('sendBeacon')
    expect(destroyRes.flushed).toBe(1)
    expect(beaconPayloads).toHaveLength(1)

    // Second visit from a different utm_source preserves visitorId AND first_touch_utm_source!
    const tracker2 = createBrowserTracker({
      endpoint: '/e',
      projectId: 'demo-tool',
      flushIntervalMs: 0,
      storage,
      locationHref: 'https://demo.example.com/?utm_source=newsletter',
      fetchImpl,
    })
    expect(tracker2.visitorId).toBe(tracker1.visitorId)
    expect(tracker2.firstTouchUtmSource).toBe('google')
    const ev3 = tracker2.pageView('/')
    expect(ev3?.utm_source).toBe('newsletter')
    expect(ev3?.first_touch_utm_source).toBe('google')
    await tracker2.destroy()
  })

  it('populates top-level session_id, auto-detects device_class (SSR/phone/tablet/desktop), and supports option & per-event overrides', async () => {
    expect(detectDeviceClassFromIndex).toBe(detectDeviceClass)

    const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

    const setMockEnv = (win: unknown, nav: unknown) => {
      if (win === undefined) {
        delete (globalThis as Record<string, unknown>).window
      } else {
        Object.defineProperty(globalThis, 'window', {
          value: win,
          configurable: true,
          writable: true,
        })
      }
      if (nav === undefined) {
        delete (globalThis as Record<string, unknown>).navigator
      } else {
        Object.defineProperty(globalThis, 'navigator', {
          value: nav,
          configurable: true,
          writable: true,
        })
      }
    }

    try {
      // 1. SSR / Node (no window) -> fallback 'desktop'
      setMockEnv(undefined, { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' })
      expect(detectDeviceClass()).toBe('desktop')

      // 2. Phone (narrow viewport + mobile UA)
      setMockEnv(
        { innerWidth: 390 },
        { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148' },
      )
      expect(detectDeviceClass()).toBe('phone')

      // 3. Tablet (mid viewport & iPad UA)
      setMockEnv(
        { innerWidth: 820 },
        { userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)' },
      )
      expect(detectDeviceClass()).toBe('tablet')

      // 4. Desktop (wide viewport + desktop UA)
      setMockEnv(
        { innerWidth: 1440 },
        { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36' },
      )
      expect(detectDeviceClass()).toBe('desktop')

      // Auto-detected device_class + top-level session_id + props.session_id
      setMockEnv(
        { innerWidth: 375 },
        { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148' },
      )
      const autoTracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        flushIntervalMs: 0,
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      const autoEv = autoTracker.track('cta_clicked', { slot: 'hero' })
      expect(autoEv?.session_id).toBe(autoTracker.sessionId)
      expect(autoEv?.props.session_id).toBe(autoTracker.sessionId)
      expect(autoEv?.props.device_class).toBe('phone')

      // Per-event override via props.device_class
      const perEventOverride = autoTracker.track('cta_clicked', {
        slot: 'footer',
        device_class: 'tablet',
      })
      expect(perEventOverride?.props.device_class).toBe('tablet')
      expect(perEventOverride?.session_id).toBe(autoTracker.sessionId)
      await autoTracker.destroy()

      // Tracker option override via BrowserTrackerOptions.deviceClass
      const optTracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        deviceClass: 'desktop',
        flushIntervalMs: 0,
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      const optEv = optTracker.pageView('/home')
      expect(optEv?.props.device_class).toBe('desktop')
      expect(optEv?.session_id).toBe(optTracker.sessionId)
      expect(optEv?.props.session_id).toBe(optTracker.sessionId)

      // Per-event props.device_class still overrides option deviceClass
      const optPerEvent = optTracker.track('custom_ev', { device_class: 'phone' })
      expect(optPerEvent?.props.device_class).toBe('phone')
      await optTracker.destroy()
    } finally {
      if (origWindowDesc) {
        Object.defineProperty(globalThis, 'window', origWindowDesc)
      } else {
        delete (globalThis as Record<string, unknown>).window
      }
      if (origNavDesc) {
        Object.defineProperty(globalThis, 'navigator', origNavDesc)
      } else {
        delete (globalThis as Record<string, unknown>).navigator
      }
    }
  })

  it('startOperation pairs *_started, step(), *_completed, and *_failed with shared operation_id, duration_ms, and idempotency', async () => {
    const fetchBatches: Array<{ events: Array<Record<string, unknown>> }> = []
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      fetchBatches.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ accepted: [] }), { status: 200 })
    }) as unknown as typeof fetch

    const tracker = createBrowserTracker({
      endpoint: '/e',
      projectId: 'dtcshield',
      env: 'production',
      flushIntervalMs: 0,
      maxBatchSize: 50,
      locationHref: 'https://dtcshield.com/scanner',
      fetchImpl,
    })

    // 1. Happy path: started -> step -> completed (idempotent)
    const op1 = tracker.startOperation('scan', { input_type: 'url' }, { path: '/scanner' })
    expect(op1.operationId).toMatch(/^op_/)
    expect(typeof op1.startedAt).toBe('number')

    const stepEv = op1.step('scan_parsed', { page_count: 3 })
    expect(stepEv?.event_name).toBe('scan_parsed')
    expect(stepEv?.operation_id).toBe(op1.operationId)
    expect(stepEv?.path).toBe('/scanner')
    expect(stepEv?.props.page_count).toBe(3)
    expect(typeof stepEv?.props.elapsed_ms).toBe('number')

    const doneEv = op1.complete({ risk_count: 2 })
    expect(doneEv?.event_name).toBe('scan_completed')
    expect(doneEv?.operation_id).toBe(op1.operationId)
    expect(doneEv?.props.risk_count).toBe(2)
    expect(typeof doneEv?.props.duration_ms).toBe('number')
    expect((doneEv?.props.duration_ms as number) >= 0).toBe(true)

    // Idempotent: duplicate complete() or subsequent fail() returns null
    expect(op1.complete({ risk_count: 99 })).toBeNull()
    expect(op1.fail('SHOULD_NOT_EMIT')).toBeNull()

    // 2. Failure with Error instance (including custom .code) & explicit operationId
    const op2 = tracker.startOperation('export', { format: 'pdf' }, { operationId: 'op_custom_42' })
    expect(op2.operationId).toBe('op_custom_42')
    const err = Object.assign(new Error('Upstream timed out'), { code: 'UPSTREAM_TIMEOUT' })
    const failEv2 = op2.fail(err, { attempt: 2 })
    expect(failEv2?.event_name).toBe('export_failed')
    expect(failEv2?.operation_id).toBe('op_custom_42')
    expect(failEv2?.props.error_code).toBe('UPSTREAM_TIMEOUT')
    expect(failEv2?.props.error_message).toBe('Upstream timed out')
    expect(failEv2?.props.attempt).toBe(2)
    expect(typeof failEv2?.props.duration_ms).toBe('number')
    expect(op2.fail('DUP')).toBeNull()
    expect(op2.complete()).toBeNull()

    // 3. Failure with string error_code and with props object
    const op3 = tracker.startOperation('checkout')
    const failEv3 = op3.fail('CARD_DECLINED', { provider: 'paddle' })
    expect(failEv3?.event_name).toBe('checkout_failed')
    expect(failEv3?.props.error_code).toBe('CARD_DECLINED')
    expect(failEv3?.props.provider).toBe('paddle')

    const op4 = tracker.startOperation('verify')
    const failEv4 = op4.fail({ error_code: 'INVALID_DOMAIN', host: 'bad.invalid' })
    expect(failEv4?.event_name).toBe('verify_failed')
    expect(failEv4?.props.error_code).toBe('INVALID_DOMAIN')
    expect(failEv4?.props.host).toBe('bad.invalid')

    await tracker.flush()
    expect(fetchBatches).toHaveLength(1)
    const names = fetchBatches[0].events.map((e) => e.event_name)
    expect(names).toEqual([
      'scan_started',
      'scan_parsed',
      'scan_completed',
      'export_started',
      'export_failed',
      'checkout_started',
      'checkout_failed',
      'verify_started',
      'verify_failed',
    ])
    // Confirm started and completed share exact operation_id
    expect(fetchBatches[0].events[0].operation_id).toBe(op1.operationId)
    expect(fetchBatches[0].events[2].operation_id).toBe(op1.operationId)

    await tracker.destroy()
  })

  it('supports identify(), persistent setContext()/clearContext(), and autoFlushOnUnload lifecycle listeners', async () => {
    const storeMap = new Map<string, string>()
    const fullStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
      getItem: (k) => storeMap.get(k) ?? null,
      setItem: (k, v) => {
        storeMap.set(k, v)
      },
      removeItem: (k) => {
        storeMap.delete(k)
      },
    }

    const tracker = createBrowserTracker({
      endpoint: '/e',
      projectId: 'demo-tool',
      storageKeyPrefix: 'custom_',
      flushIntervalMs: 0,
      storage: fullStorage,
      fetchImpl: async () => new Response('{}', { status: 200 }),
    })

    // Initially anonymous
    expect(tracker.userId).toBeNull()
    const anonEv = tracker.track('landing_viewed')
    expect(anonEv?.actor_key).toBe(`anon:${tracker.visitorId}`)
    expect(anonEv?.visitor_id).toBe(tracker.visitorId)

    // identify(userId) switches actor_key & persists ${keyPrefix}user_id
    tracker.identify('usr_42')
    expect(tracker.userId).toBe('usr_42')
    expect(storeMap.get('custom_user_id')).toBe('usr_42')

    const identifiedEv = tracker.track('checkout_started')
    expect(identifiedEv?.actor_key).toBe('user:usr_42')
    expect(identifiedEv?.visitor_id).toBe(tracker.visitorId)

    // New tracker instance restores persisted userId from storage
    const restoredTracker = createBrowserTracker({
      endpoint: '/e',
      projectId: 'demo-tool',
      storageKeyPrefix: 'custom_',
      flushIntervalMs: 0,
      storage: fullStorage,
      fetchImpl: async () => new Response('{}', { status: 200 }),
    })
    expect(restoredTracker.userId).toBe('usr_42')
    expect(restoredTracker.pageView('/dashboard')?.actor_key).toBe('user:usr_42')
    await restoredTracker.destroy()

    // identify(null) clears persisted userId & switches actor_key back to anon:${visitorId}
    tracker.identify(null)
    expect(tracker.userId).toBeNull()
    expect(storeMap.has('custom_user_id')).toBe(false)
    expect(tracker.track('logged_out')?.actor_key).toBe(`anon:${tracker.visitorId}`)

    // Minimal storage without removeItem also clears cleanly
    const minMap = new Map<string, string>()
    const minStorage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: (k) => minMap.get(k) ?? null,
      setItem: (k, v) => {
        minMap.set(k, v)
      },
    }
    const minTracker = createBrowserTracker({
      endpoint: '/e',
      projectId: 'demo-tool',
      flushIntervalMs: 0,
      storage: minStorage,
      fetchImpl: async () => new Response('{}', { status: 200 }),
    })
    minTracker.identify('usr_min')
    expect(minTracker.userId).toBe('usr_min')
    minTracker.identify(null)
    expect(minTracker.userId).toBeNull()
    const minReloaded = createBrowserTracker({
      endpoint: '/e',
      projectId: 'demo-tool',
      flushIntervalMs: 0,
      storage: minStorage,
      fetchImpl: async () => new Response('{}', { status: 200 }),
    })
    expect(minReloaded.userId).toBeNull()
    await minTracker.destroy()
    await minReloaded.destroy()

    // setContext() merges persistent context props; event-specific props override; clearContext() resets
    tracker.setContext({ plan: 'pro', exp_checkout: 'v2' })
    tracker.setContext({ region: 'us' })
    const ctxEv = tracker.track('feature_used', { exp_checkout: 'override_v3', action: 'export' })
    expect(ctxEv?.props.plan).toBe('pro')
    expect(ctxEv?.props.region).toBe('us')
    expect(ctxEv?.props.exp_checkout).toBe('override_v3')
    expect(ctxEv?.props.action).toBe('export')

    const ctxPv = tracker.pageView('/settings', { tab: 'billing' })
    expect(ctxPv?.props.plan).toBe('pro')
    expect(ctxPv?.props.exp_checkout).toBe('v2')
    expect(ctxPv?.props.tab).toBe('billing')

    tracker.clearContext()
    const afterClearEv = tracker.track('after_clear')
    expect(afterClearEv?.props.plan).toBeUndefined()
    expect(afterClearEv?.props.region).toBeUndefined()
    expect(afterClearEv?.props.exp_checkout).toBeUndefined()
    await tracker.destroy()

    // visibilitychange (hidden) & pagehide auto-flush via sendBeacon, cleaned up on destroy(), opt-out via autoFlushOnUnload: false
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const origWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window')

    const docListeners = new Map<string, Set<() => void>>()
    const winListeners = new Map<string, Set<() => void>>()
    const mockDoc = {
      visibilityState: 'visible' as 'visible' | 'hidden',
      addEventListener: vi.fn((type: string, fn: () => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type)!.add(fn)
      }),
      removeEventListener: vi.fn((type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn)
      }),
    }
    const mockWin = {
      innerWidth: 1440,
      addEventListener: vi.fn((type: string, fn: () => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set())
        winListeners.get(type)!.add(fn)
      }),
      removeEventListener: vi.fn((type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn)
      }),
    }

    Object.defineProperty(globalThis, 'document', { value: mockDoc, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'window', { value: mockWin, configurable: true, writable: true })

    try {
      const beaconCalls: string[] = []
      const unloadTracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        flushIntervalMs: 0,
        sendBeaconImpl: (_url, data) => {
          beaconCalls.push(data)
          return true
        },
      })

      expect(docListeners.get('visibilitychange')?.size).toBe(1)
      expect(winListeners.get('pagehide')?.size).toBe(1)

      // visibilitychange while still 'visible' does NOT flush
      unloadTracker.track('still_visible')
      for (const fn of docListeners.get('visibilitychange') ?? []) fn()
      expect(beaconCalls).toHaveLength(0)
      expect(unloadTracker.queueLength).toBe(1)

      // visibilitychange when 'hidden' flushes via sendBeacon
      mockDoc.visibilityState = 'hidden'
      for (const fn of docListeners.get('visibilitychange') ?? []) fn()
      expect(beaconCalls).toHaveLength(1)
      expect(unloadTracker.queueLength).toBe(0)

      // pagehide flushes via sendBeacon
      mockDoc.visibilityState = 'visible'
      unloadTracker.track('closing_tab')
      for (const fn of winListeners.get('pagehide') ?? []) fn()
      expect(beaconCalls).toHaveLength(2)
      expect(unloadTracker.queueLength).toBe(0)

      // destroy() removes both listeners cleanly
      await unloadTracker.destroy()
      expect(docListeners.get('visibilitychange')?.size).toBe(0)
      expect(winListeners.get('pagehide')?.size).toBe(0)

      // autoFlushOnUnload: false attaches neither listener
      mockDoc.addEventListener.mockClear()
      mockWin.addEventListener.mockClear()
      const noUnloadTracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        sendBeaconImpl: () => true,
      })
      expect(mockDoc.addEventListener).not.toHaveBeenCalled()
      expect(mockWin.addEventListener).not.toHaveBeenCalled()
      await noUnloadTracker.destroy()
    } finally {
      if (origDocDesc) {
        Object.defineProperty(globalThis, 'document', origDocDesc)
      } else {
        delete (globalThis as Record<string, unknown>).document
      }
      if (origWinDesc) {
        Object.defineProperty(globalThis, 'window', origWinDesc)
      } else {
        delete (globalThis as Record<string, unknown>).window
      }
    }
  })

  it('captures document.referrer into props.referrer and marks ?qa=1 / ?qa=true as internal traffic', async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'document', {
      value: {
        referrer: 'https://www.google.com/search?q=runway+calc',
        visibilityState: 'visible',
      },
      configurable: true,
      writable: true,
    })

    try {
      const qaOneTracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        env: 'sandbox',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        locationHref: 'https://demo-sandbox.workers.dev/calc?qa=1',
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      const evQa1 = qaOneTracker.pageView()
      expect(evQa1?.is_internal).toBe(true)
      expect(evQa1?.traffic).toBe('internal')
      expect(evQa1?.props.referrer).toBe('https://www.google.com/search?q=runway+calc')
      await qaOneTracker.destroy()

      const qaTrueTracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        env: 'sandbox',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        locationHref: 'https://demo-sandbox.workers.dev/calc?qa=true',
        referrer: 'https://news.ycombinator.com/',
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      const evQaTrue = qaTrueTracker.track('calc_run')
      expect(evQaTrue?.is_internal).toBe(true)
      expect(evQaTrue?.traffic).toBe('internal')
      expect(evQaTrue?.props.referrer).toBe('https://news.ycombinator.com/')
      await qaTrueTracker.destroy()

      const humanTracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        env: 'sandbox',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        locationHref: 'https://demo-sandbox.workers.dev/calc',
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      const evHuman = humanTracker.pageView()
      expect(evHuman?.is_internal).toBe(false)
      expect(evHuman?.traffic).toBe('human')
      expect(evHuman?.props.referrer).toBe('https://www.google.com/search?q=runway+calc')
      await humanTracker.destroy()
    } finally {
      if (origDocDesc) {
        Object.defineProperty(globalThis, 'document', origDocDesc)
      } else {
        delete (globalThis as Record<string, unknown>).document
      }
    }
  })

  it('persists QA mode (?qa=1, ?qa=true, utm_source=qa, options.qa) in sessionStorage across page navigations and degrades safely when sessionStorage throws', async () => {
    const origSessionDesc = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    const sessionMap = new Map<string, string>()
    const mockSessionStorage = {
      getItem: vi.fn((k: string) => sessionMap.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => {
        sessionMap.set(k, v)
      }),
      removeItem: vi.fn((k: string) => {
        sessionMap.delete(k)
      }),
    }

    Object.defineProperty(globalThis, 'sessionStorage', {
      value: mockSessionStorage,
      configurable: true,
      writable: true,
    })

    try {
      // 1. Landing page with ?qa=1 persists sessionStorage['aisaas_qa'] = '1'
      const page1Tracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        env: 'production',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        locationHref: 'https://demo.example.com/?qa=1',
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      expect(sessionMap.get('aisaas_qa')).toBe('1')
      const ev1 = page1Tracker.pageView()
      expect(ev1?.is_internal).toBe(true)
      expect(ev1?.traffic).toBe('internal')
      expect(ev1?.props.qa).toBe(true)
      await page1Tracker.destroy()

      // 2. Subsequent page in same tab WITHOUT ?qa=1 stays internal with props.qa: true
      const page2Tracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        env: 'production',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        locationHref: 'https://demo.example.com/pricing',
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      const ev2 = page2Tracker.track('cta_clicked', { slot: 'hero' })
      expect(ev2?.is_internal).toBe(true)
      expect(ev2?.traffic).toBe('internal')
      expect(ev2?.props.qa).toBe(true)
      await page2Tracker.destroy()

      // 3. utm_source=qa and options.qa === true also persist sessionStorage['aisaas_qa'] = '1'
      sessionMap.clear()
      const utmQaTracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        env: 'production',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        locationHref: 'https://demo.example.com/?utm_source=qa',
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      expect(sessionMap.get('aisaas_qa')).toBe('1')
      expect(utmQaTracker.pageView()?.props.qa).toBe(true)
      await utmQaTracker.destroy()

      sessionMap.clear()
      const optQaTracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        env: 'production',
        qa: true,
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        locationHref: 'https://demo.example.com/dashboard',
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      expect(sessionMap.get('aisaas_qa')).toBe('1')
      const evOpt = optQaTracker.track('tool_run')
      expect(evOpt?.is_internal).toBe(true)
      expect(evOpt?.traffic).toBe('internal')
      expect(evOpt?.props.qa).toBe(true)
      await optQaTracker.destroy()

      // 4. Restricted / private-mode sessionStorage that throws never crashes tracker
      Object.defineProperty(globalThis, 'sessionStorage', {
        value: {
          getItem: () => {
            throw new Error('SecurityError')
          },
          setItem: () => {
            throw new Error('QuotaExceededError')
          },
        },
        configurable: true,
        writable: true,
      })
      const safeTracker = createBrowserTracker({
        endpoint: '/e',
        projectId: 'demo-tool',
        env: 'production',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        locationHref: 'https://demo.example.com/?qa=true',
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      const safeEv = safeTracker.pageView()
      expect(safeEv?.is_internal).toBe(true)
      expect(safeEv?.traffic).toBe('internal')
      expect(safeEv?.props.qa).toBe(true)
      await safeTracker.destroy()
    } finally {
      if (origSessionDesc) {
        Object.defineProperty(globalThis, 'sessionStorage', origSessionDesc)
      } else {
        delete (globalThis as Record<string, unknown>).sessionStorage
      }
    }
  })
})

describe('@aisaaskit/kit/http — Fetch, Hono, Next.js & SSE route handlers', () => {
  it('handles Fetch actions with validation, auth guards, idempotency replay/conflict, and accurate status codes', async () => {
    const idempotencyStore = new IdempotencyStore()
    let execCount = 0

    const handler = createFetchActionHandler(
      adminAction,
      async (ctx, input) => {
        execCount++
        if (input.target === 'rate-limit') {
          throw new AisaasError('RATE_LIMITED', 'Slow down')
        }
        if (input.target === 'crash') {
          throw new Error('secret db stacktrace')
        }
        return ctx.done({ purged: `${input.target}:${execCount}` })
      },
      {
        idempotencyStore,
        resolveActor: (req) => {
          const role = req.headers.get('x-test-role')
          if (!role) return null
          return {
            actor: {
              kind: 'user',
              key: `user:${role}`,
              userId: role,
              role: role === 'admin' ? 'admin' : 'user',
              plan: 'pro',
            },
            setCookieHeader: 'aisaas_vid=test; Path=/; HttpOnly',
          }
        },
      },
    )

    // 401 when unauthenticated
    const unauth = await handler(
      new Request('https://app.example.com/api/admin/purge', {
        method: 'POST',
        body: JSON.stringify({ target: 'cache' }),
      }),
    )
    expect(unauth.status).toBe(401)
    expect((await unauth.json()).code).toBe('UNAUTHORIZED')

    // 403 when non-admin
    const forbidden = await handler(
      new Request('https://app.example.com/api/admin/purge', {
        method: 'POST',
        headers: { 'x-test-role': 'user' },
        body: JSON.stringify({ target: 'cache' }),
      }),
    )
    expect(forbidden.status).toBe(403)
    expect((await forbidden.json()).code).toBe('FORBIDDEN')

    // 400 when required Idempotency-Key missing
    const missingIdem = await handler(
      new Request('https://app.example.com/api/admin/purge', {
        method: 'POST',
        headers: { 'x-test-role': 'admin' },
        body: JSON.stringify({ target: 'cache' }),
      }),
    )
    expect(missingIdem.status).toBe(400)
    expect((await missingIdem.json()).code).toBe('VALIDATION_ERROR')

    // 200 success + Set-Cookie header
    const okRes = await handler(
      new Request('https://app.example.com/api/admin/purge', {
        method: 'POST',
        headers: { 'x-test-role': 'admin', 'idempotency-key': 'purge-1' },
        body: JSON.stringify({ target: 'cache' }),
      }),
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('set-cookie')).toContain('aisaas_vid=test')
    expect(await okRes.json()).toEqual({ ok: true, terminal: 'done', data: { purged: 'cache:1' } })

    // 200 idempotent replay (execCount stays 1)
    const replayRes = await handler(
      new Request('https://app.example.com/api/admin/purge', {
        method: 'POST',
        headers: { 'x-test-role': 'admin', 'idempotency-key': 'purge-1' },
        body: JSON.stringify({ target: 'cache' }),
      }),
    )
    expect(replayRes.status).toBe(200)
    expect(replayRes.headers.get('x-idempotency-replayed')).toBe('true')
    expect(await replayRes.json()).toEqual({ ok: true, terminal: 'done', data: { purged: 'cache:1' } })
    expect(execCount).toBe(1)

    // 409 idempotency conflict on different payload
    const conflictRes = await handler(
      new Request('https://app.example.com/api/admin/purge', {
        method: 'POST',
        headers: { 'x-test-role': 'admin', 'idempotency-key': 'purge-1' },
        body: JSON.stringify({ target: 'other' }),
      }),
    )
    expect(conflictRes.status).toBe(409)
    expect((await conflictRes.json()).code).toBe('IDEMPOTENCY_CONFLICT')

    // 429 rate limited
    const rlRes = await handler(
      new Request('https://app.example.com/api/admin/purge', {
        method: 'POST',
        headers: { 'x-test-role': 'admin', 'idempotency-key': 'purge-rl' },
        body: JSON.stringify({ target: 'rate-limit' }),
      }),
    )
    expect(rlRes.status).toBe(429)
    expect((await rlRes.json()).code).toBe('RATE_LIMITED')

    // 500 internal error masks raw error message by default
    const errRes = await handler(
      new Request('https://app.example.com/api/admin/purge', {
        method: 'POST',
        headers: { 'x-test-role': 'admin', 'idempotency-key': 'purge-err' },
        body: JSON.stringify({ target: 'crash' }),
      }),
    )
    expect(errRes.status).toBe(500)
    const errBody = await errRes.json()
    expect(errBody.code).toBe('INTERNAL_ERROR')
    expect(errBody.message).toBe('Internal server error')
  })

  it('works cleanly with Hono and Next.js App Router adapters for POST and GET actions', async () => {
    const honoRoute = createHonoActionRoute<typeof echoAction.input, typeof echoAction.output, { region: string }>(
      echoAction,
      async (ctx, input) => ctx.done({ echoed: `${ctx.runtime.region}:${input.text}`, length: input.text.length }),
    )
    const honoRes = await honoRoute({
      req: {
        raw: new Request('https://app.example.com/api/echo', {
          method: 'POST',
          body: JSON.stringify({ text: 'hello' }),
        }),
      },
      env: { region: 'sin' },
    })
    expect(honoRes.status).toBe(200)
    expect(await honoRes.json()).toEqual({
      ok: true,
      terminal: 'done',
      data: { echoed: 'sin:hello', length: 5 },
    })

    const nextHandler = createNextRouteHandler(getStatusAction)
    const nextRes = await nextHandler(new Request('https://app.example.com/api/status?id=job_42'))
    expect(nextRes.status).toBe(200)
    expect(await nextRes.json()).toEqual({
      ok: true,
      terminal: 'done',
      data: { id: 'job_42', status: 'ready' },
    })

    // SSE response sets strict anti-buffering headers
    const sseRes = createSseResponse((w) => {
      w.send({ ok: true })
    })
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    expect(sseRes.headers.get('cache-control')).toBe('no-cache, no-transform')
    expect(await sseRes.text()).toBe('data: {"ok":true}\n\ndata: [DONE]\n\n')
  })

  it('createHonoActionRoute forwards executionCtx for waitUntil and safely handles throwing Hono getter in non-Worker tests', async () => {
    const backgroundTasks: Promise<unknown>[] = []
    let seenExecCtx = false

    const route = createHonoActionRoute<typeof echoAction.input, typeof echoAction.output, { region: string }>(
      echoAction,
      async (ctx, input) => {
        if (ctx.executionCtx?.waitUntil) {
          seenExecCtx = true
          ctx.executionCtx.waitUntil(Promise.resolve(`bg:${input.text}`))
        }
        return ctx.done({ echoed: `${ctx.runtime.region}:${input.text}`, length: input.text.length })
      },
    )

    // 1. Worker context with executionCtx.waitUntil
    const workerRes = await route({
      req: {
        raw: new Request('https://app.example.com/api/echo', {
          method: 'POST',
          body: JSON.stringify({ text: 'edge' }),
        }),
      },
      env: { region: 'iad' },
      executionCtx: {
        waitUntil: (p) => {
          backgroundTasks.push(p)
        },
      },
    })
    expect(workerRes.status).toBe(200)
    expect(seenExecCtx).toBe(true)
    expect(backgroundTasks).toHaveLength(1)
    expect(await backgroundTasks[0]).toBe('bg:edge')

    // 2. Non-Worker Hono context whose `c.executionCtx` getter throws
    seenExecCtx = false
    const throwingHonoCtx = {
      req: {
        raw: new Request('https://app.example.com/api/echo', {
          method: 'POST',
          body: JSON.stringify({ text: 'node-test' }),
        }),
      },
      env: { region: 'local' },
      get executionCtx(): never {
        throw new Error('This context has no ExecutionContext')
      },
    }
    const nodeRes = await route(throwingHonoCtx)
    expect(nodeRes.status).toBe(200)
    expect(seenExecCtx).toBe(false)
    expect(await nodeRes.json()).toEqual({
      ok: true,
      terminal: 'done',
      data: { echoed: 'local:node-test', length: 9 },
    })

    // 3. Fail-closed 401 when resolveActor reports invalid_bearer_token even on public action
    const guardedPublicHandler = createFetchActionHandler(echoAction, {
      resolveActor: () => ({ actor: null, authError: 'invalid_bearer_token' as const }),
    })
    const invalidBearerRes = await guardedPublicHandler(
      new Request('https://app.example.com/api/echo', {
        method: 'POST',
        headers: { Authorization: 'Bearer forged.token' },
        body: JSON.stringify({ text: 'hello' }),
      }),
    )
    expect(invalidBearerRes.status).toBe(401)
    expect((await invalidBearerRes.json()).code).toBe('UNAUTHORIZED')
  })
})

describe('@aisaaskit/kit/http — A06 action input transforms run exactly once per request', () => {
  const cases = [
    { label: 'identity', fn: (x: string): string | number => x, expected: '42' },
    { label: 'number', fn: (x: string): string | number => Number(x), expected: 42 },
    { label: 'append', fn: (x: string): string | number => `${x}!`, expected: '42!' },
  ] as const

  function makeProbe(
    fn: (x: string) => string | number,
    opts: { auth?: 'public' | 'required'; entitlement?: boolean; idempotency?: 'none' | 'optional' } = {},
  ) {
    const counts = { transform: 0, handler: 0 }
    const action = defineAction({
      name: 'probe',
      summary: 'Transform probe',
      input: z.object({
        x: z.string().transform((x) => {
          counts.transform++
          return fn(x)
        }),
        mode: z.enum(['ok', 'throw', 'badOutput']).default('ok'),
      }),
      output: z.union([z.string(), z.number()]),
      effect: 'write',
      auth: opts.auth ?? 'public',
      idempotency: opts.idempotency ?? 'none',
      ...(opts.entitlement ? { entitlement: { feature: 'probe', reserve: 1, bucket: 'delivery' as const } } : {}),
      expose: { http: 'POST /probe' },
      handler: (ctx, { x, mode }) => {
        counts.handler++
        if (mode === 'throw') throw new Error('handler boom')
        if (mode === 'badOutput') return ctx.done({ not: 'valid' } as unknown as string)
        return ctx.done(x)
      },
    })
    return { action, counts }
  }

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    new Request('http://localhost/probe', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
    })

  for (const c of cases) {
    it(`direct/Fetch/Hono/Next produce the same value with one transform and one handler call (${c.label})`, async () => {
      const direct = makeProbe(c.fn)
      const d = await direct.action.execute({ requestId: 'r', operationId: 'o' }, { x: '42' })
      expect(d.data).toStrictEqual(c.expected)
      expect(direct.counts).toEqual({ transform: 1, handler: 1 })

      const entries: Array<[string, (a: ReturnType<typeof makeProbe>['action']) => (req: Request) => Promise<Response>]> = [
        ['fetch', (a) => (req) => createFetchActionHandler(a)(req, {})],
        [
          'hono',
          (a) => (req) =>
            createHonoActionRoute(a)({ req: { raw: req }, env: {} } as unknown as Parameters<
              ReturnType<typeof createHonoActionRoute>
            >[0]),
        ],
        ['next', (a) => (req) => createNextRouteHandler(a)(req, {})],
      ]
      for (const [entry, make] of entries) {
        const probe = makeProbe(c.fn)
        const res = await make(probe.action)(post({ x: '42' }))
        expect(res.status, entry).toBe(200)
        expect((await res.json()).data, entry).toStrictEqual(c.expected)
        expect(probe.counts, entry).toEqual({ transform: 1, handler: 1 })
      }
    })
  }

  function makeEngine(opts: { exhausted?: boolean } = {}) {
    const stats = { require: 0, settle: 0, release: 0 }
    const engine = {
      async require() {
        stats.require++
        if (opts.exhausted) throw new AisaasError('QUOTA_EXCEEDED', 'quota exhausted')
        return {
          operationId: 'op',
          deduplicatedDelivery: false,
          reservation: null,
          async settle() {
            stats.settle++
          },
          async release() {
            stats.release++
          },
          async markPendingReconcile() {},
        }
      },
    }
    return { engine: engine as unknown as NonNullable<Parameters<typeof createFetchActionHandler>[1]>['entitlementEngine'], stats }
  }

  it('controls: invalid input, unauthorized, handler failure, invalid output, quota exhausted, duplicate idempotency key', async () => {
    // invalid input -> 400, nothing reserved, handler not called
    {
      const p = makeProbe((x) => `${x}!`, { entitlement: true })
      const { engine, stats } = makeEngine()
      const res = await createFetchActionHandler(p.action, { entitlementEngine: engine })(post({ x: 42 }), {})
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('VALIDATION_ERROR')
      expect(p.counts.handler).toBe(0)
      expect(stats).toEqual({ require: 0, settle: 0, release: 0 })
    }
    // unauthorized -> 401 before parsing/reserving
    {
      const p = makeProbe((x) => `${x}!`, { auth: 'required', entitlement: true })
      const { engine, stats } = makeEngine()
      const res = await createFetchActionHandler(p.action, { entitlementEngine: engine })(post({ x: '42' }), {})
      expect(res.status).toBe(401)
      expect(p.counts).toEqual({ transform: 0, handler: 0 })
      expect(stats.require).toBe(0)
    }
    // handler failure -> 500, reservation released once, never settled
    {
      const p = makeProbe((x) => `${x}!`, { entitlement: true })
      const { engine, stats } = makeEngine()
      const res = await createFetchActionHandler(p.action, { entitlementEngine: engine })(
        post({ x: '42', mode: 'throw' }),
        {},
      )
      expect(res.status).toBe(500)
      expect(p.counts).toEqual({ transform: 1, handler: 1 })
      expect(stats).toEqual({ require: 1, settle: 0, release: 1 })
    }
    // invalid output -> 500, reservation released once, never settled
    {
      const p = makeProbe((x) => `${x}!`, { entitlement: true })
      const { engine, stats } = makeEngine()
      const res = await createFetchActionHandler(p.action, { entitlementEngine: engine })(
        post({ x: '42', mode: 'badOutput' }),
        {},
      )
      expect(res.status).toBe(500)
      expect(p.counts).toEqual({ transform: 1, handler: 1 })
      expect(stats).toEqual({ require: 1, settle: 0, release: 1 })
    }
    // quota exhausted -> handler never runs, nothing settled
    {
      const p = makeProbe((x) => `${x}!`, { entitlement: true })
      const { engine, stats } = makeEngine({ exhausted: true })
      const res = await createFetchActionHandler(p.action, { entitlementEngine: engine })(post({ x: '42' }), {})
      expect(res.ok).toBe(false)
      expect((await res.json()).code).toBe('QUOTA_EXCEEDED')
      expect(p.counts.handler).toBe(0)
      expect(stats).toEqual({ require: 1, settle: 0, release: 0 })
    }
    // success + duplicate idempotency key -> one handler run, one settle, replay returns same data
    {
      const p = makeProbe((x) => `${x}!`, { entitlement: true, idempotency: 'optional' })
      const { engine, stats } = makeEngine()
      const handler = createFetchActionHandler(p.action, {
        entitlementEngine: engine,
        idempotencyStore: new IdempotencyStore(),
      })
      const first = await handler(post({ x: '42' }, { 'idempotency-key': 'k-1' }), {})
      expect(first.status).toBe(200)
      expect((await first.json()).data).toBe('42!')
      expect(p.counts).toEqual({ transform: 1, handler: 1 })
      const second = await handler(post({ x: '42' }, { 'idempotency-key': 'k-1' }), {})
      expect(second.status).toBe(200)
      expect(second.headers.get('x-idempotency-replayed')).toBe('true')
      expect((await second.json()).data).toBe('42!')
      expect(p.counts.handler).toBe(1)
      expect(p.counts.transform).toBe(2) // once per request, never twice within one request
      expect(stats).toEqual({ require: 1, settle: 1, release: 0 })
    }
  })
})

describe('@aisaaskit/kit client → http — A06 end-to-end transforms run once on the server', () => {
  const cases = [
    { label: 'identity', fn: (x: string): string | number => x, expected: '42' },
    { label: 'number', fn: (x: string): string | number => Number(x), expected: 42 },
    { label: 'append', fn: (x: string): string | number => `${x}!`, expected: '42!' },
  ] as const

  function makeProbe(fn: (x: string) => string | number) {
    const counts = { transform: 0, handler: 0 }
    const action = defineAction({
      name: 'probe',
      summary: 'Transform probe',
      input: z.object({
        x: z.string().transform((x) => {
          counts.transform++
          return fn(x)
        }),
      }),
      output: z.union([z.string(), z.number()]),
      effect: 'read',
      auth: 'public',
      expose: { http: 'POST /probe' },
      handler: (ctx, { x }) => {
        counts.handler++
        return ctx.done(x)
      },
    })
    return { action, counts }
  }

  for (const c of cases) {
    it(`createActionClient.call → createFetchActionHandler yields ${JSON.stringify(c.expected)} with 1 server transform (${c.label})`, async () => {
      // Separate definitions so client-side validation and server parsing are counted independently.
      const client = makeProbe(c.fn)
      const server = makeProbe(c.fn)
      const sentBodies: unknown[] = []
      const serverHandler = createFetchActionHandler(server.action)
      const api = createActionClient({
        baseUrl: 'http://localhost',
        fetchImpl: async (input, init) => {
          sentBodies.push(JSON.parse(String(init?.body)))
          return serverHandler(new Request(String(input), init), {})
        },
      })
      const res = await api.call(client.action, { x: '42' })
      expect(res.data).toStrictEqual(c.expected)
      expect(sentBodies).toEqual([{ x: '42' }])
      expect(server.counts).toEqual({ transform: 1, handler: 1 })
      expect(client.counts.handler).toBe(0)
    })
  }

  it('client validation still rejects invalid input before any request; stream sends raw input', async () => {
    const { action } = makeProbe((x) => `${x}!`)
    const fetchImpl = vi.fn(async () => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    const api = createActionClient({ baseUrl: 'http://localhost', fetchImpl })
    await expect(api.call(action, { x: 42 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(fetchImpl).not.toHaveBeenCalled()

    for await (const _frame of api.stream(action, { x: '42' })) {
      // drain
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(JSON.parse(String(init.body))).toEqual({ x: '42' })
  })
})
