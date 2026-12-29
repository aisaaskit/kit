import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineTracking, type FirstPartyEvent } from '@aisaaskit/core'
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
    expect(kitIndex.createExtensionOriginGuard).toBe(createExtensionOriginGuard)
    expect(kitIndex.isAllowedExtensionOrigin).toBe(isAllowedExtensionOrigin)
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
