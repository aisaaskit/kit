import { describe, expect, it, vi } from 'vitest'
import type { UsageCostRecord } from '@aisaaskit/core'
import {
  createDynamicAiRouter,
  type DynamicAiRouterOptions,
  type LogicalModelRoute,
  type RemoteResolvedModelTarget,
  type RemoteSiteAiRouting,
  type RemoteSiteAiRoutingResponse,
} from '../ai.js'
import { createDynamicAiRouter as createDynamicAiRouterFromIndex } from '../index.js'

const DEFAULT_ROUTE: LogicalModelRoute = {
  primary: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: 'https://local.fallback/v1' },
  fallbacks: [{ provider: 'anthropic', model: 'claude-3-5-haiku' }],
}

const PRIMARY_TARGET: RemoteResolvedModelTarget = {
  gateway_id: 'gw-openrouter',
  provider: 'openrouter',
  model: 'anthropic/claude-3.7-sonnet',
  base_url: 'https://openrouter.ai/api/v1',
  api_key_secret_name: 'OPENROUTER_API_KEY',
  pricing: { inputPer1M: 3.5, outputPer1M: 14.0 },
}

const FALLBACK_TARGET: RemoteResolvedModelTarget = {
  gateway_id: 'gw-openai',
  provider: 'openai',
  model: 'gpt-4.1-mini',
  base_url: 'https://api.openai.com/v1',
  api_key_secret_name: 'OPENAI_API_KEY',
  pricing: { inputPer1M: 0.4, outputPer1M: 1.6 },
}

const CANARY_TARGET: RemoteResolvedModelTarget = {
  gateway_id: 'gw-gemini',
  provider: 'google-ai-studio',
  model: 'gemini-2.5-pro',
  base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
  api_key_secret_name: 'GEMINI_API_KEY',
  pricing: { inputPer1M: 1.25, outputPer1M: 10.0 },
}

const EMERGENCY_TARGET: RemoteResolvedModelTarget = {
  gateway_id: 'gw-deepseek',
  provider: 'deepseek',
  model: 'deepseek-chat',
  base_url: 'https://api.deepseek.com/v1',
  api_key_secret_name: 'DEEPSEEK_API_KEY',
  pricing: { inputPer1M: 0.27, outputPer1M: 1.1 },
}

function makeDashboardResponse(
  resolved: RemoteSiteAiRouting | null,
  overrides?: Partial<RemoteSiteAiRoutingResponse>,
): Response {
  const payload: RemoteSiteAiRoutingResponse = {
    ok: true,
    project_id: 'site-alpha',
    env: 'production',
    config: resolved ? { enabled: resolved.enabled } : null,
    resolved,
    ...overrides,
  }
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function makeOpenAiChatJson(content: string, promptTokens = 1000, completionTokens = 500): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl_dyn_1',
      choices: [
        {
          finish_reason: 'stop',
          message: { role: 'assistant', content },
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  )
}

function makeHarness(
  fetchImpl: typeof fetch,
  overrides: Partial<DynamicAiRouterOptions> = {},
) {
  let nowMs = 1_700_000_000_000
  const router = createDynamicAiRouter({
    projectId: 'site-alpha',
    environment: 'production',
    dashboardUrl: 'https://dash.aisaas.test/',
    dashboardToken: 'tok_dash_123',
    env: {
      OPENROUTER_API_KEY: 'sk-openrouter-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      GEMINI_API_KEY: 'sk-gemini-secret',
      DEEPSEEK_API_KEY: 'sk-deepseek-secret',
    },
    defaultRoute: DEFAULT_ROUTE,
    fetchImpl,
    now: () => nowMs,
    ...overrides,
  })
  return {
    router,
    advanceMs: (ms: number) => {
      nowMs += ms
    },
  }
}

describe('@aisaaskit/kit/ai: createDynamicAiRouter', () => {
  it('re-exports createDynamicAiRouter from package root index', () => {
    expect(createDynamicAiRouterFromIndex).toBe(createDynamicAiRouter)
  })

  it('fetches live remote routing, caches for 60s TTL, and refetches after TTL or invalidateCache()', async () => {
    let callCount = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1
      expect(String(input)).toBe(
        'https://dash.aisaas.test/v1/projects/site-alpha/environments/production/ai/routing',
      )
      expect(init?.method).toBe('GET')
      const headers = init?.headers as Record<string, string>
      expect(headers.authorization).toBe('Bearer tok_dash_123')
      return makeDashboardResponse({
        enabled: true,
        primary: {
          ...PRIMARY_TARGET,
          model: callCount === 1 ? 'anthropic/claude-3.7-sonnet' : 'anthropic/claude-4-sonnet',
        },
        fallbacks: [FALLBACK_TARGET],
        max_steps: 9,
        max_cost_usd: 0.42,
      })
    })

    const { router, advanceMs } = makeHarness(fetchMock as unknown as typeof fetch)

    // 1st call -> live fetch
    const first = await router.resolveRoute('user:1')
    expect(first.source).toBe('remote')
    expect(first.cached).toBe(false)
    expect(first.stale).toBe(false)
    expect(first.route.primary.model).toBe('anthropic/claude-3.7-sonnet')
    expect(first.route.fallbacks.map((f) => f.model)).toEqual(['gpt-4.1-mini'])
    expect(first.maxSteps).toBe(9)
    expect(first.maxCostUsd).toBe(0.42)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Within 60s TTL -> cache hit, no extra fetch
    advanceMs(59_999)
    const cached = await router.resolveRoute('user:2')
    expect(cached.source).toBe('remote')
    expect(cached.cached).toBe(true)
    expect(cached.route.primary.model).toBe('anthropic/claude-3.7-sonnet')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Past 60s TTL -> refreshes
    advanceMs(2)
    const refreshed = await router.resolveRoute('user:2')
    expect(refreshed.source).toBe('remote')
    expect(refreshed.cached).toBe(false)
    expect(refreshed.route.primary.model).toBe('anthropic/claude-4-sonnet')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Explicit invalidateCache() bypasses TTL immediately
    router.invalidateCache()
    const invalidated = await router.resolveRoute('user:2')
    expect(invalidated.source).toBe('remote')
    expect(invalidated.cached).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('resolves per-target secrets from options.env (with AI_API_KEY fallback), wires live pricing, and skips missing secrets cleanly', async () => {
    const gatewayRequests: Array<{ url: string; auth: string | undefined; model: string }> = []
    const usageRecords: UsageCostRecord[] = []

    const dashboardFetch = vi.fn(async () =>
      makeDashboardResponse({
        enabled: true,
        primary: PRIMARY_TARGET,
        fallbacks: [
          // Missing secret -> skipped cleanly
          {
            gateway_id: 'gw-missing',
            provider: 'missing-provider',
            model: 'missing-model',
            base_url: 'https://missing.example/v1',
            api_key_secret_name: 'NON_EXISTENT_SECRET',
          },
          FALLBACK_TARGET,
        ],
      }),
    )

    const gatewayFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string }
      gatewayRequests.push({
        url: String(input),
        auth: headers.authorization,
        model: body.model,
      })
      return makeOpenAiChatJson('hello from openrouter', 2_000, 1_000)
    })

    const { router } = makeHarness(dashboardFetch as unknown as typeof fetch, {
      env: {
        OPENROUTER_API_KEY: 'sk-or-live-999',
        OPENAI_API_KEY: 'sk-oa-live-888',
      },
      gatewayFetchImpl: gatewayFetch as unknown as typeof fetch,
      onUsageCost: (rec) => {
        usageRecords.push(rec)
      },
    })

    const resolution = await router.resolveRoute('user:pricing')
    expect(resolution.source).toBe('remote')
    expect(resolution.route.primary.model).toBe(PRIMARY_TARGET.model)
    expect(resolution.route.primary.pricing).toEqual({ inputPer1M: 3.5, outputPer1M: 14.0 })
    expect(resolution.route.fallbacks.map((t) => t.model)).toEqual([FALLBACK_TARGET.model])
    expect(resolution.skippedTargets).toHaveLength(1)
    expect(resolution.skippedTargets[0]).toMatchObject({
      role: 'fallback',
      apiKeySecretName: 'NON_EXISTENT_SECRET',
      reason: 'missing_api_key_secret',
    })
    // Ensure raw secrets are NEVER exposed on ModelTarget
    expect(JSON.stringify(resolution)).not.toContain('sk-or-live-999')
    expect(JSON.stringify(resolution)).not.toContain('sk-oa-live-888')

    // Run an actual chat turn through getRouter() and verify gateway URL, Bearer key, and catalog pricing
    const aiRouter = await router.getRouter('user:pricing')
    const turn = await aiRouter.runChatTurn({
      model: 'default',
      healthKey: 'chat:main',
      operationId: 'op-1',
      actorKey: 'user:pricing',
      feature: 'chat',
      messages: [
        {
          id: 'm1',
          role: 'user',
          content: 'hi',
          createdAt: new Date().toISOString(),
        },
      ],
    })

    expect(gatewayRequests).toEqual([
      {
        url: 'https://openrouter.ai/api/v1/chat/completions',
        auth: 'Bearer sk-or-live-999',
        model: 'anthropic/claude-3.7-sonnet',
      },
    ])
    // Cost = (2000 * 3.5 + 1000 * 14.0) / 1_000_000 = 0.021
    expect(turn.usage.costUsd).toBeCloseTo(0.021, 8)
    expect(turn.usage.pricingSource).toBe('configured')
    expect(turn.usage.costEstimated).toBe(false)
    expect(usageRecords).toHaveLength(1)
    expect(usageRecords[0].cost_usd).toBeCloseTo(0.021, 8)

    // Also verify fallback to AI_API_KEY when target-specific secret is absent, and local_fallback when ALL secrets are missing
    const fallbackKeyRouter = makeHarness(dashboardFetch as unknown as typeof fetch, {
      env: { AI_API_KEY: 'sk-generic-fallback' },
      gatewayFetchImpl: gatewayFetch as unknown as typeof fetch,
    }).router
    const genericRes = await fallbackKeyRouter.resolveRoute('user:generic')
    expect(genericRes.source).toBe('remote')
    expect(genericRes.skippedTargets).toHaveLength(0)

    const noSecretsRouter = makeHarness(dashboardFetch as unknown as typeof fetch, {
      env: {},
    }).router
    const noSecretRes = await noSecretsRouter.resolveRoute('user:nosecret')
    expect(noSecretRes.source).toBe('local_fallback')
    expect(noSecretRes.fallbackReason).toBe('no_resolvable_targets')
    expect(noSecretRes.route.primary.model).toBe(DEFAULT_ROUTE.primary.model)
  })

  it('routes deterministically for canary rollout_percent (0%, 100%, and 50%) with original primary as first fallback', async () => {
    let rolloutPercent = 0
    const fetchMock = vi.fn(async () =>
      makeDashboardResponse({
        enabled: true,
        primary: PRIMARY_TARGET,
        fallbacks: [FALLBACK_TARGET],
        canary: {
          ...CANARY_TARGET,
          rollout_percent: rolloutPercent,
        },
      }),
    )

    const { router } = makeHarness(fetchMock as unknown as typeof fetch)

    // 0% -> never hits canary
    for (let i = 0; i < 30; i++) {
      const res = await router.resolveRoute(`actor-${i}`)
      expect(res.canaryActive).toBe(false)
      expect(res.route.primary.model).toBe(PRIMARY_TARGET.model)
      expect(res.route.fallbacks.map((f) => f.model)).toEqual([FALLBACK_TARGET.model])
    }

    // 100% -> always hits canary, original primary becomes fallbacks[0]
    rolloutPercent = 100
    router.invalidateCache()
    for (let i = 0; i < 20; i++) {
      const res = await router.resolveRoute(`actor-${i}`)
      expect(res.canaryActive).toBe(true)
      expect(res.route.primary.model).toBe(CANARY_TARGET.model)
      expect(res.route.fallbacks.map((f) => f.model)).toEqual([
        PRIMARY_TARGET.model,
        FALLBACK_TARGET.model,
      ])
    }
    // Even without actorKey, 100% canary still applies
    const noActor100 = await router.resolveRoute()
    expect(noActor100.canaryActive).toBe(true)
    expect(noActor100.route.primary.model).toBe(CANARY_TARGET.model)

    // 50% -> deterministic per actorKey and splits meaningfully across a population
    rolloutPercent = 50
    router.invalidateCache()
    let canaryHits = 0
    const firstPassDecisions = new Map<string, boolean>()

    for (let i = 0; i < 100; i++) {
      const actor = `tenant-user-${i}`
      const res = await router.resolveRoute(actor)
      expect(res.canaryBucket).toBeTypeOf('number')
      expect(res.canaryBucket!).toBeGreaterThanOrEqual(0)
      expect(res.canaryBucket!).toBeLessThan(100)
      expect(res.canaryActive).toBe(res.canaryBucket! < 50)
      firstPassDecisions.set(actor, res.canaryActive)
      if (res.canaryActive) {
        canaryHits += 1
        expect(res.route.primary.model).toBe(CANARY_TARGET.model)
        expect(res.route.fallbacks[0].model).toBe(PRIMARY_TARGET.model)
      } else {
        expect(res.route.primary.model).toBe(PRIMARY_TARGET.model)
      }
    }

    // Reasonable ~50% distribution across 100 deterministic actors
    expect(canaryHits).toBeGreaterThan(30)
    expect(canaryHits).toBeLessThan(70)

    // Verify 100% determinism on repeat evaluation
    for (const [actor, expected] of firstPassDecisions) {
      const again = await router.resolveRoute(actor)
      expect(again.canaryActive).toBe(expected)
    }
  })

  it('immediately promotes emergency_fallback to primary when enabled=true (overriding canary)', async () => {
    let emergencyEnabled = true
    const fetchMock = vi.fn(async () =>
      makeDashboardResponse({
        enabled: true,
        primary: PRIMARY_TARGET,
        fallbacks: [FALLBACK_TARGET],
        canary: { ...CANARY_TARGET, rollout_percent: 100 },
        emergency_fallback: {
          ...EMERGENCY_TARGET,
          enabled: emergencyEnabled,
        },
      }),
    )

    const { router } = makeHarness(fetchMock as unknown as typeof fetch)

    const active = await router.resolveRoute('user:vip')
    expect(active.source).toBe('remote')
    expect(active.emergencyActive).toBe(true)
    expect(active.canaryActive).toBe(false)
    expect(active.route.primary.model).toBe(EMERGENCY_TARGET.model)
    expect(active.route.primary.gatewayId).toBe(EMERGENCY_TARGET.gateway_id)
    expect(active.route.fallbacks.map((f) => f.model)).toEqual([
      PRIMARY_TARGET.model,
      FALLBACK_TARGET.model,
    ])

    // Verify getRouter() wires emergency target as primary
    const aiRouter = await router.getRouter('user:vip')
    expect(aiRouter.getRoute('default')?.primary.model).toBe(EMERGENCY_TARGET.model)

    // Disable emergency -> canary (100%) resumes
    emergencyEnabled = false
    router.invalidateCache()
    const inactive = await router.resolveRoute('user:vip')
    expect(inactive.emergencyActive).toBe(false)
    expect(inactive.canaryActive).toBe(true)
    expect(inactive.route.primary.model).toBe(CANARY_TARGET.model)
  })

  it('clamps maxSteps and maxCostUsd overrides to positive finite numbers', async () => {
    const cases: Array<{
      max_steps: number | null | undefined
      max_cost_usd: number | null | undefined
      expectedSteps: number | undefined
      expectedCost: number | undefined
    }> = [
      { max_steps: 12, max_cost_usd: 0.75, expectedSteps: 12, expectedCost: 0.75 },
      { max_steps: 4.9, max_cost_usd: 0.01, expectedSteps: 4, expectedCost: 0.01 },
      { max_steps: 0, max_cost_usd: 0, expectedSteps: undefined, expectedCost: undefined },
      { max_steps: -5, max_cost_usd: -1.2, expectedSteps: undefined, expectedCost: undefined },
      {
        max_steps: Number.POSITIVE_INFINITY,
        max_cost_usd: Number.NaN,
        expectedSteps: undefined,
        expectedCost: undefined,
      },
    ]

    for (const tc of cases) {
      const fetchMock = vi.fn(async () =>
        makeDashboardResponse({
          enabled: true,
          primary: PRIMARY_TARGET,
          max_steps: tc.max_steps,
          max_cost_usd: tc.max_cost_usd,
        }),
      )
      const { router } = makeHarness(fetchMock as unknown as typeof fetch)
      const res = await router.resolveRoute('user:limits')
      expect(res.maxSteps).toBe(tc.expectedSteps)
      expect(res.maxCostUsd).toBe(tc.expectedCost)
    }
  })

  it('silently falls back to defaultRoute on unconfigured credentials, disabled remote config, HTTP 500, network failure, and timeout, plus stale-while-error', async () => {
    // 1. Missing dashboardUrl / dashboardToken -> zero network calls
    const unconfiguredFetch = vi.fn(async () => {
      throw new Error('should not be called')
    })
    const unconfigured = createDynamicAiRouter({
      projectId: 'site-alpha',
      environment: 'production',
      defaultRoute: DEFAULT_ROUTE,
      fetchImpl: unconfiguredFetch as unknown as typeof fetch,
    })
    const unconfRes = await unconfigured.resolveRoute('user:1')
    expect(unconfRes.source).toBe('local_fallback')
    expect(unconfRes.fallbackReason).toBe('unconfigured')
    expect(unconfRes.route.primary.model).toBe(DEFAULT_ROUTE.primary.model)
    expect(unconfiguredFetch).not.toHaveBeenCalled()

    // 2. Dashboard returns resolved.enabled === false
    const disabledFetch = vi.fn(async () =>
      makeDashboardResponse({ enabled: false, primary: PRIMARY_TARGET }),
    )
    const disabled = makeHarness(disabledFetch as unknown as typeof fetch).router
    const disabledRes = await disabled.resolveRoute('user:1')
    expect(disabledRes.source).toBe('local_fallback')
    expect(disabledRes.fallbackReason).toBe('disabled')
    expect(disabledRes.route.primary.model).toBe(DEFAULT_ROUTE.primary.model)

    // 3. HTTP 500 -> graceful local_fallback with zero throw
    const http500Fetch = vi.fn(async () => new Response('Internal Server Error', { status: 500 }))
    const http500 = makeHarness(http500Fetch as unknown as typeof fetch).router
    const http500Res = await http500.resolveRoute('user:1')
    expect(http500Res.source).toBe('local_fallback')
    expect(http500Res.fallbackReason).toBe('fetch_error')
    expect(http500Res.route.primary.model).toBe(DEFAULT_ROUTE.primary.model)
    const fallbackAiRouter = await http500.getRouter('user:1')
    expect(fallbackAiRouter.getRoute('default')?.primary.model).toBe(DEFAULT_ROUTE.primary.model)

    // 4. Network error -> graceful local_fallback with zero throw
    const netErrFetch = vi.fn(async () => {
      throw new TypeError('fetch failed: ECONNREFUSED')
    })
    const netErr = makeHarness(netErrFetch as unknown as typeof fetch).router
    const netErrRes = await netErr.resolveRoute('user:1')
    expect(netErrRes.source).toBe('local_fallback')
    expect(netErrRes.fallbackReason).toBe('fetch_error')

    // 5. Timeout (AbortSignal) -> graceful local_fallback with zero throw
    const timeoutFetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          })
        }),
    )
    const timedOut = makeHarness(timeoutFetch as unknown as typeof fetch, {
      fetchTimeoutMs: 25,
    }).router
    const timeoutRes = await timedOut.resolveRoute('user:1')
    expect(timeoutRes.source).toBe('local_fallback')
    expect(timeoutRes.fallbackReason).toBe('fetch_error')

    // 6. Stale-while-error: previously cached remote config survives subsequent Dashboard 500
    let failRefresh = false
    const flakyFetch = vi.fn(async () => {
      if (failRefresh) {
        return new Response('down', { status: 503 })
      }
      return makeDashboardResponse({
        enabled: true,
        primary: PRIMARY_TARGET,
        fallbacks: [FALLBACK_TARGET],
      })
    })
    const { router: staleRouter, advanceMs } = makeHarness(flakyFetch as unknown as typeof fetch)
    const live = await staleRouter.resolveRoute('user:stale')
    expect(live.source).toBe('remote')
    expect(live.stale).toBe(false)

    failRefresh = true
    advanceMs(65_000)
    const stale = await staleRouter.resolveRoute('user:stale')
    expect(stale.source).toBe('remote')
    expect(stale.cached).toBe(true)
    expect(stale.stale).toBe(true)
    expect(stale.route.primary.model).toBe(PRIMARY_TARGET.model)
    expect(flakyFetch).toHaveBeenCalledTimes(2)
  })
})
