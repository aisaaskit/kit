import { defineTracking, type FirstPartyEvent } from '@aisaaskit/core'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { recordServerEvent } from '@aisaaskit/kit/analytics'
import {
  createMcpAnalyticsTelemetryHook,
  createMcpServerHandler,
} from '../mcp-server.js'

function createTrackingWhitelist() {
  const tracking = defineTracking({
    events: {
      mcp_handshake: {
        source: 'server',
        passive: true,
        properties: z.object({}).passthrough(),
        destinations: ['first_party'],
      },
      mcp_tool_call: {
        source: 'server',
        passive: false,
        properties: z.object({}).passthrough(),
        destinations: ['first_party'],
      },
      mcp_quota_hit: {
        source: 'server',
        passive: false,
        properties: z.object({}).passthrough(),
        destinations: ['first_party'],
      },
    },
  })
  return tracking.compileArtifacts().serverWhitelist
}

describe('v0.3.43 SDK: recordServerEvent QA/Bot classification & createMcpAnalyticsTelemetryHook', () => {
  it('forces traffic=internal on QA requests in recordServerEvent and prevents utm_source=mcp_server masking', async () => {
    const whitelist = createTrackingWhitelist()
    const written: FirstPartyEvent[] = []

    // 1. QA via X-AISaaS-QA: 1 header + default utmSource: 'mcp_server'
    const qaHeaderReq = new Request('https://demo.example.com/api/mcp', {
      method: 'POST',
      headers: {
        'X-AISaaS-QA': '1',
        'user-agent': 'Mozilla/5.0 Chrome/128.0',
      },
    })
    const r1 = await recordServerEvent({
      whitelist,
      projectId: 'demo-app',
      env: 'production',
      eventName: 'mcp_tool_call',
      actorKey: 'mcp:anonymous',
      utmSource: 'mcp_server',
      channel: 'mcp',
      request: qaHeaderReq,
      props: { tool: 'scan', status: 200, http_status: 200 },
      sink: (ev) => void written.push(ev),
    })
    expect(r1.ok).toBe(true)
    expect(written[0]).toMatchObject({
      traffic: 'internal',
      is_internal: true,
      utm_source: 'qa',
      path: '/api/mcp',
      props: { channel: 'internal' },
    })

    // 2. QA via ?utm_source=qa query param + default utmSource: 'mcp_server'
    const qaQueryReq = new Request('https://demo.example.com/api/mcp?utm_source=playwright', {
      method: 'POST',
    })
    const r2 = await recordServerEvent({
      whitelist,
      projectId: 'demo-app',
      env: 'production',
      eventName: 'mcp_tool_call',
      actorKey: 'mcp:anonymous',
      utmSource: 'mcp_server',
      channel: 'mcp',
      request: qaQueryReq,
      props: { tool: 'scan' },
      sink: (ev) => void written.push(ev),
    })
    expect(r2.ok).toBe(true)
    expect(written[1]).toMatchObject({
      traffic: 'internal',
      is_internal: true,
      utm_source: 'playwright',
      props: { channel: 'internal' },
    })

    // 3. Bot UA + cf metadata classified as bot while preserving utm_source: 'mcp_server'
    const botRes = await recordServerEvent({
      whitelist,
      projectId: 'demo-app',
      env: 'production',
      eventName: 'mcp_tool_call',
      actorKey: 'mcp:anonymous',
      utmSource: 'mcp_server',
      channel: 'mcp',
      headers: { 'user-agent': 'curl/8.7.1' },
      cf: { country: 'US', asn: 16509, asOrganization: 'Amazon.com, Inc.' },
      props: { tool: 'scan' },
      sink: (ev) => void written.push(ev),
    })
    expect(botRes.ok).toBe(true)
    expect(written[2]).toMatchObject({
      traffic: 'bot',
      is_internal: false,
      utm_source: 'mcp_server',
      country: 'US',
      asn: 16509,
      as_org: 'Amazon.com, Inc.',
    })
  })

  it('dual-writes status+http_status, preserves error_code, tags surface=mcp_server, emits mcp_quota_hit, and honors quotaErrorTransport', async () => {
    const events: FirstPartyEvent[] = []
    const pending: Promise<unknown>[] = []
    const execCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) }
    let denyQuota = false

    const makeServer = (quotaErrorTransport?: 'tool_result' | 'http_429') =>
      createMcpServerHandler({
        name: 'demo-mcp',
        version: '1.0.0',
        ...(quotaErrorTransport ? { quotaErrorTransport } : {}),
        checkQuota: () =>
          denyQuota
            ? {
                allowed: false,
                errorCode: 'quota_exceeded',
                message: 'Free trial limit reached',
                limit: 5,
                remaining: 0,
              }
            : { allowed: true },
        tools: [
          {
            name: 'check_claim',
            description: 'Check a claim',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            access: 'trial',
            execute: async (args: { text?: string }) => {
              if (args.text === 'bad') {
                return {
                  isError: true,
                  content: [{ type: 'text', text: JSON.stringify({ error_code: 'invalid_claim' }) }],
                  structuredContent: { error_code: 'invalid_claim' },
                }
              }
              return { ok: true }
            },
          },
        ],
        onTelemetry: createMcpAnalyticsTelemetryHook({
          projectId: 'demo-app',
          env: 'production',
          sink: (ev) => void events.push(ev),
        }),
      })

    const handler = makeServer()

    // 1. Unauthenticated handshake -> bot + dual status/http_status
    const initRes = await handler(
      new Request('https://demo.example.com/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Claude-Desktop/1.0' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
      undefined,
      execCtx,
    )
    expect(initRes.status).toBe(200)
    await Promise.all(pending.splice(0))
    expect(events.at(-1)).toMatchObject({
      event_name: 'mcp_handshake',
      traffic: 'bot',
      props: { status: 200, http_status: 200, ok: true },
    })

    // 2. Human tool_call failure -> surface: 'mcp_server' + preserved error_code
    const errRes = await handler(
      new Request('https://demo.example.com/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Claude-Desktop/1.0' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'check_claim', arguments: { text: 'bad' } },
        }),
      }),
      undefined,
      execCtx,
    )
    expect(errRes.status).toBe(200)
    await Promise.all(pending.splice(0))
    expect(events.at(-1)).toMatchObject({
      event_name: 'mcp_tool_call',
      traffic: 'human',
      utm_source: 'mcp_server',
      props: {
        status: 400,
        http_status: 400,
        error_code: 'invalid_claim',
        surface: 'mcp_server',
      },
    })

    // 3. Quota hit (default transport='tool_result' -> HTTP 200 isError:true) emits BOTH mcp_tool_call AND mcp_quota_hit
    denyQuota = true
    const beforeQuotaCount = events.length
    const quotaRes = await handler(
      new Request('https://demo.example.com/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Claude-Desktop/1.0' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'check_claim', arguments: { text: 'ok' } },
        }),
      }),
      undefined,
      execCtx,
    )
    expect(quotaRes.status).toBe(200)
    await Promise.all(pending.splice(0))
    const quotaEvents = events.slice(beforeQuotaCount)
    expect(quotaEvents.map((e) => e.event_name)).toEqual(['mcp_tool_call', 'mcp_quota_hit'])
    expect(quotaEvents[0]).toMatchObject({
      props: { status: 429, http_status: 429, error_code: 'quota_exceeded', surface: 'mcp_server' },
    })
    expect(quotaEvents[1]).toMatchObject({
      event_name: 'mcp_quota_hit',
      props: {
        tool: 'check_claim',
        status: 429,
        http_status: 429,
        error_code: 'quota_exceeded',
        surface: 'mcp_server',
      },
    })

    // 4. QA probe hitting quota -> BOTH events forced internal with utm_source='qa'
    const beforeQaQuotaCount = events.length
    await handler(
      new Request('https://demo.example.com/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-AISaaS-QA': '1',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'check_claim', arguments: { text: 'ok' } },
        }),
      }),
      undefined,
      execCtx,
    )
    await Promise.all(pending.splice(0))
    const qaQuotaEvents = events.slice(beforeQaQuotaCount)
    expect(qaQuotaEvents).toHaveLength(2)
    for (const ev of qaQuotaEvents) {
      expect(ev.traffic).toBe('internal')
      expect(ev.is_internal).toBe(true)
      expect(ev.utm_source).toBe('qa')
      expect(ev.props.channel).toBe('internal')
    }

    // 5. Optional quotaErrorTransport: 'http_429' returns HTTP 429 JSON-RPC error
    const http429Handler = makeServer('http_429')
    const res429 = await http429Handler(
      new Request('https://demo.example.com/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'check_claim', arguments: { text: 'ok' } },
        }),
      }),
      undefined,
      execCtx,
    )
    expect(res429.status).toBe(429)
    const body429 = (await res429.json()) as { error?: { code?: number; data?: { error_code?: string } } }
    expect(body429.error?.code).toBe(-32029)
    expect(body429.error?.data?.error_code).toBe('quota_exceeded')
  })
})
