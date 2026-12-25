import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AisaasError,
  compileTrackingArtifacts,
  defineAction,
  defineConfig,
  defineTracking,
  sha256Hex,
} from '../index.js'

describe('@aisaaskit/core: sha256Hex', () => {
  it('matches NIST standard SHA-256 test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })
})

describe('@aisaaskit/core: defineConfig', () => {
  it('accepts valid typed config across layouts with secret references', () => {
    const cfg = defineConfig({
      project_id: 'dtc-shield',
      layout: 'tool-first',
      envs: {
        local: { domain: 'localhost:4321', robotsNoIndex: true },
        sandbox: { domain: 'sandbox.shopguard.com', d1DatabaseId: 'd1-sb', r2Bucket: 'r2-sb' },
        production: { domain: 'shopguard.com', d1DatabaseId: 'd1-prod', r2Bucket: 'r2-prod' },
      },
      plugins: ['@aisaaskit/plugin-ml'],
      billing: {
        provider: 'paddle',
        secretRef: 'env:PADDLE_API_KEY',
        webhookSecretRef: 'secret://paddle/webhook',
      },
    })
    expect(cfg.project_id).toBe('dtc-shield')
    expect(cfg.layout).toBe('tool-first')
    expect(Object.isFrozen(cfg)).toBe(true)

    const gameCfg = defineConfig({
      project_id: 'chaos-portal',
      layout: 'game-portal',
      envs: { production: { domain: 'chaos.example.com' } },
    })
    expect(gameCfg.layout).toBe('game-portal')
  })

  it('rejects plaintext secrets in sensitive keys or secret-like values', () => {
    expect(() =>
      defineConfig({
        project_id: 'demo-site',
        layout: 'workspace-first',
        envs: { local: { domain: 'localhost' } },
        billing: { provider: 'paddle', secretRef: 'pdl_live_apikey_1234567890abcdef' },
      }),
    ).toThrow(AisaasError)

    expect(() =>
      defineConfig({
        project_id: 'demo-site',
        layout: 'content-first',
        envs: { local: { domain: 'localhost' } },
        meta: { openaiApiKey: 'plain-secret-value' },
      }),
    ).toThrow(/SECRET_IN_CONFIG|secret reference/i)

    expect(() =>
      defineConfig({
        project_id: 'demo-site',
        layout: 'tool-first',
        envs: { local: { domain: 'localhost' } },
        meta: { note: 'sk-1234567890abcdef123456' },
      }),
    ).toThrow(/Plaintext secret detected/)
  })

  it('rejects shared sandbox and production domain/D1/R2 bindings', () => {
    expect(() =>
      defineConfig({
        project_id: 'iso-test',
        layout: 'tool-first',
        envs: {
          sandbox: { domain: 'sb.example.com', d1DatabaseId: 'same-db' },
          production: { domain: 'example.com', d1DatabaseId: 'same-db' },
        },
      }),
    ).toThrow(/same D1 database ID/)
  })
})

describe('@aisaaskit/core: defineAction', () => {
  const ScanReportSchema = z.object({
    url: z.string().url(),
    score: z.number().int().min(0).max(100),
  })

  const scanStore = defineAction({
    name: 'scanStore',
    summary: 'Scan a store page and generate compliance report',
    input: z.object({ url: z.string().url(), forceUndone: z.boolean().optional() }),
    output: ScanReportSchema,
    effect: 'write',
    auth: 'optional',
    entitlement: {
      feature: 'storeScan',
      reserve: 1,
      bucket: 'attempt_and_delivery',
      globalDailyCostCapUsd: 25,
    },
    maskForPlan: 'scanReportFreeMask',
    idempotency: 'required',
    expose: {
      http: 'POST /api/scan/store',
      mcp: false,
    },
    async handler(ctx, input) {
      if (input.forceUndone) {
        return ctx.undone({ url: input.url, score: 0 }, 'upstream_pending')
      }
      return ctx.done({ url: input.url, score: 92 })
    },
  })

  it('parses HTTP route, validates input/output, and returns ctx.done / ctx.undone states', async () => {
    expect(scanStore.httpRoute).toEqual({ method: 'POST', path: '/api/scan/store' })
    expect(scanStore.expose.mcp).toBe(false)
    expect(scanStore.maskForPlan).toBe('scanReportFreeMask')

    const doneRes = await scanStore.execute(
      { requestId: 'req-1', operationId: 'op-1' },
      { url: 'https://shop.example.com' },
    )
    expect(doneRes).toEqual({
      ok: true,
      terminal: 'done',
      data: { url: 'https://shop.example.com', score: 92 },
    })

    const undoneRes = await scanStore.execute(
      { requestId: 'req-2', operationId: 'op-2' },
      { url: 'https://shop.example.com', forceUndone: true },
    )
    expect(undoneRes).toEqual({
      ok: true,
      terminal: 'undone',
      data: { url: 'https://shop.example.com', score: 0 },
      reason: 'upstream_pending',
    })
  })

  it('enforces Zod input validation and auth guards', async () => {
    await expect(
      scanStore.execute({ requestId: 'req-3', operationId: 'op-3' }, { url: 'not-a-url' }),
    ).rejects.toThrow(/Invalid input/)

    const adminAction = defineAction({
      name: 'purgeCache',
      summary: 'Purge CDN cache',
      input: z.object({}),
      output: z.object({ purged: z.boolean() }),
      effect: 'write',
      auth: 'admin',
      async handler(ctx) {
        return ctx.done({ purged: true })
      },
    })

    await expect(
      adminAction.execute(
        { requestId: 'req-4', operationId: 'op-4', user: { id: 'u1', role: 'user' } },
        {},
      ),
    ).rejects.toThrow(/admin privileges/)
  })
})

describe('@aisaaskit/core: defineTracking & compileTrackingArtifacts', () => {
  it('compiles client validator, server whitelist, passive list, and deterministic digest', () => {
    const tracking = defineTracking({
      entities: {
        registry: './content/catalog.json',
        items: {
          'solver-sudoku': { version: '1.2.0', kind: 'solver' },
          'game-hex': { version: '2.0.0', kind: 'game' },
        },
      },
      events: {
        game_ready: {
          source: 'client',
          passive: true,
          properties: z.object({ gameId: z.string() }),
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
          properties: z.object({ durationMs: z.number().int().nonnegative() }),
          destinations: ['first_party', 'ga4'],
        },
      },
    })

    const artifacts = compileTrackingArtifacts(tracking)

    expect(artifacts.clientValidator.allowedEvents).toEqual(['game_ready', 'page_engaged'])
    expect(artifacts.serverWhitelist.allowedEvents).toEqual([
      'game_ready',
      'page_engaged',
      'scan_completed',
    ])
    expect(artifacts.dashboardPassiveEvents).toEqual(['game_ready'])
    expect(artifacts.dashboardActiveEvents).toEqual(['page_engaged', 'scan_completed'])
    expect(artifacts.ga4Events).toEqual(['scan_completed'])
    expect(artifacts.serverWhitelist.hasEntity('solver-sudoku', '1.2.0')).toBe(true)
    expect(artifacts.serverWhitelist.hasEntity('solver-sudoku', '9.9.9')).toBe(false)
    expect(artifacts.serverWhitelist.hasEntity('unknown-game')).toBe(false)

    // Client cannot emit server-only events
    expect(artifacts.clientValidator.validate('scan_completed', { durationMs: 100 }).ok).toBe(false)
    expect(artifacts.clientValidator.validate('page_engaged', { trigger: 'scroll' }).ok).toBe(true)
    expect(artifacts.clientValidator.validate('page_engaged', { trigger: 'hover' }).ok).toBe(false)

    // Server can emit server events
    expect(
      artifacts.serverWhitelist.validate('scan_completed', { durationMs: 250 }, 'server').ok,
    ).toBe(true)
    expect(artifacts.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(tracking.compileArtifacts().digest).toBe(artifacts.digest)
  })

  it('preserves well-known browser/system envelope props in validateEvent without weakening schema validation', () => {
    const tracking = defineTracking({
      events: {
        tool_run: {
          source: 'both',
          passive: false,
          properties: z.object({
            tool: z.string().min(1),
            latency_ms: z.number().int().nonnegative(),
          }),
          destinations: ['first_party'],
        },
        strict_path_event: {
          source: 'client',
          passive: false,
          properties: z.object({
            path: z
              .string()
              .startsWith('/')
              .transform((p) => p.toLowerCase()),
          }),
          destinations: ['first_party'],
        },
      },
    })

    // 1. All well-known system envelope keys with valid primitives are preserved while unknown keys remain stripped
    const res = tracking.validateEvent('tool_run', {
      tool: 'formatter',
      latency_ms: 42,
      device_class: 'desktop',
      session_id: 'sess-123',
      referrer: 'https://google.com/',
      path: '/tools/formatter',
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'spring_launch',
      qa: true,
      is_qa: 1,
      arbitrary_unknown: 'should-be-stripped',
    })
    expect(res.ok).toBe(true)
    expect(res.data).toEqual({
      tool: 'formatter',
      latency_ms: 42,
      device_class: 'desktop',
      session_id: 'sess-123',
      referrer: 'https://google.com/',
      path: '/tools/formatter',
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'spring_launch',
      qa: true,
      is_qa: 1,
    })
    expect(res.data).not.toHaveProperty('arbitrary_unknown')

    // 2. Non-primitive or non-finite values on envelope keys are NOT preserved
    const badEnvValues = tracking.validateEvent('tool_run', {
      tool: 'formatter',
      latency_ms: 10,
      device_class: { nested: 'object' },
      session_id: null,
      referrer: ['https://example.com'],
      utm_campaign: Number.NaN,
      qa: undefined,
    })
    expect(badEnvValues.ok).toBe(true)
    expect(badEnvValues.data).toEqual({ tool: 'formatter', latency_ms: 10 })

    // 3. Schema-declared fields (even if named like an envelope key) still enforce strict validation & transforms
    const badPath = tracking.validateEvent('strict_path_event', {
      path: 'relative-not-allowed',
      device_class: 'phone',
    })
    expect(badPath.ok).toBe(false)

    const goodPath = tracking.validateEvent('strict_path_event', {
      path: '/Tools/Alpha',
      device_class: 'phone',
      session_id: 'sess-999',
    })
    expect(goodPath.ok).toBe(true)
    expect(goodPath.data).toEqual({
      path: '/tools/alpha',
      device_class: 'phone',
      session_id: 'sess-999',
    })
  })
})
