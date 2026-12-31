import { describe, expect, it, vi } from 'vitest'
import type { KeyValueStore } from '../adapters.js'
import {
  assignExperimentCookie,
  buildZeroClsFlagBootstrapScript,
  createEdgeFlagsClient,
  createFlagExposureQueue,
  DEFAULT_EXPERIMENT_COOKIE_NAME,
  evaluateFlagRuleDefinition,
  flagBucket,
  fnv1a32,
  queueFlagExposure,
  readExperimentCookie,
  type FlagRuleDefinition,
} from '../flags.js'

function createMemoryKv(): KeyValueStore & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    async get(key) {
      return store.get(key) ?? null
    },
    async put(key, value) {
      store.set(key, value)
    },
    async delete(key) {
      store.delete(key)
    },
  }
}

describe('Zero-CLS Edge Flags Engine (flags.ts)', () => {
  describe('FNV-1a 32-bit hash & Console parity', () => {
    it('matches standard FNV-1a 32-bit test vectors and Console bucketing formula', () => {
      // Standard FNV-1a 32-bit vectors
      expect(fnv1a32('')).toBe(0x811c9dc5)
      expect(fnv1a32('a')).toBe(0xe40c292c)
      expect(fnv1a32('foobar')).toBe(0xbf9cf968)
      // Deterministic UTF-8 multibyte stability
      expect(fnv1a32('定价页:user_中文_42')).toBe(fnv1a32('定价页:user_中文_42'))

      // Exact Console formula: fnv1a32(`${flagKey}:${actorKey}`) % 100
      for (const actor of ['anon:1', 'user:42', 'user:alice@example.com', 'org:acme']) {
        expect(flagBucket('pricing_v2', actor)).toBe(fnv1a32(`pricing_v2:${actor}`) % 100)
        expect(flagBucket('pricing_v2', actor)).toBeGreaterThanOrEqual(0)
        expect(flagBucket('pricing_v2', actor)).toBeLessThan(100)
      }
    })

    it('evaluates boolean, percentage, variant, and targeting rules identically to Console', () => {
      const variantFlag: FlagRuleDefinition = {
        flag_key: 'hero_cta',
        kind: 'variant',
        enabled: true,
        rollout_percent: 100,
        variants: [
          { key: 'control', weight: 50 },
          { key: 'treatment', weight: 50 },
        ],
        rules: [{ attribute: 'country', op: 'in', value: ['US', 'CA'] }],
      }

      // Rule mismatch -> excluded
      expect(evaluateFlagRuleDefinition(variantFlag, 'user:1', { country: 'DE' })).toEqual({
        enabled: false,
        variant: null,
        reason: 'rule_mismatch',
      })

      // Disabled -> disabled
      expect(
        evaluateFlagRuleDefinition({ ...variantFlag, enabled: false }, 'user:1', { country: 'US' }),
      ).toEqual({
        enabled: false,
        variant: null,
        reason: 'disabled',
      })

      // Deterministic variant assignment matching Console exact point calculation
      const counts = { control: 0, treatment: 0 }
      for (let i = 0; i < 200; i++) {
        const actor = `anon:visitor_${i}`
        const res = evaluateFlagRuleDefinition(variantFlag, actor, { country: 'US' })
        expect(res.enabled).toBe(true)
        expect(res.reason).toBe('variant')

        // Cross-check against exact Console variant point calculation
        const point = ((fnv1a32(`hero_cta:variant:${actor}`) % 10000) / 10000) * 100
        const expected = point < 50 ? 'control' : 'treatment'
        expect(res.variant).toBe(expected)
        counts[expected] += 1
      }
      // Healthy split (non-degenerate)
      expect(counts.control).toBeGreaterThan(60)
      expect(counts.treatment).toBeGreaterThan(60)

      // Percentage rollout flag
      const pctFlag: FlagRuleDefinition = {
        flag_key: 'fast_lane',
        kind: 'percentage',
        enabled: true,
        rollout_percent: 40,
        variants: [],
        rules: [{ attribute: 'plan', op: 'eq', value: 'pro' }],
      }
      for (let i = 0; i < 50; i++) {
        const actor = `user:${i}`
        const expectedIn = flagBucket('fast_lane', actor) < 40
        const res = evaluateFlagRuleDefinition(pctFlag, actor, { plan: 'pro' })
        expect(res.enabled).toBe(expectedIn)
        expect(res.reason).toBe(expectedIn ? 'rollout' : 'rollout_excluded')
      }
    })
  })

  describe('createEdgeFlagsClient', () => {
    const sampleFlags: FlagRuleDefinition[] = [
      {
        flag_key: 'checkout_v2',
        kind: 'variant',
        enabled: true,
        rollout_percent: 100,
        variants: [
          { key: 'a', weight: 50 },
          { key: 'b', weight: 50 },
        ],
        rules: [],
      },
      {
        flag_key: 'beta_ui',
        kind: 'boolean',
        enabled: true,
        rollout_percent: 100,
        variants: [],
        rules: [],
      },
    ]

    it('fetches /flags/ruleset, caches in memory + KV, revalidates with ETag 304, and evaluates locally in 0ms', async () => {
      let nowMs = 1_000_000
      const kv = createMemoryKv()
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string> | undefined
        if (headers?.['if-none-match'] === '"v1"') {
          return new Response(null, { status: 304, headers: { etag: '"v1"' } })
        }
        return new Response(JSON.stringify({ flags: sampleFlags, version: 1 }), {
          status: 200,
          headers: { etag: '"v1"', 'content-type': 'application/json' },
        })
      })

      const client = createEdgeFlagsClient({
        baseUrl: 'https://console.aisaaskit.app',
        projectId: 'proj-1',
        env: 'production',
        token: 'tok-edge',
        kv,
        ttlMs: 30_000,
        fetchImpl: fetchMock as unknown as typeof fetch,
        now: () => nowMs,
      })

      // First evaluate fetches ruleset once
      const map1 = await client.evaluate('anon:u1')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://console.aisaaskit.app/v1/projects/proj-1/environments/production/flags/ruleset',
      )
      expect(map1.beta_ui.enabled).toBe(true)
      expect(['a', 'b']).toContain(map1.checkout_v2.variant)
      expect(kv.store.size).toBe(1)

      // Subsequent sync/async evaluations within TTL make 0 network calls
      const vSync = client.variantSync('checkout_v2', 'anon:u1')
      expect(vSync).toBe(map1.checkout_v2.variant)
      await client.isEnabled('beta_ui', 'anon:u2')
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // After TTL expires, sends If-None-Match and handles 304 cleanly
      nowMs += 35_000
      await client.sync()
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const secondHeaders = fetchMock.mock.calls[1][1]?.headers as Record<string, string>
      expect(secondHeaders['if-none-match']).toBe('"v1"')
      expect(client.getRuleset()?.fetchedAtMs).toBe(nowMs)

      // A cold client sharing the same KV loads snapshot from KV with 0 HTTP calls!
      const coldFetch = vi.fn()
      const coldClient = createEdgeFlagsClient({
        baseUrl: 'https://console.aisaaskit.app',
        projectId: 'proj-1',
        env: 'production',
        token: 'tok-edge',
        kv,
        ttlMs: 30_000,
        fetchImpl: coldFetch as unknown as typeof fetch,
        now: () => nowMs + 1000,
      })
      expect(await coldClient.isEnabled('beta_ui', 'anon:u9')).toBe(true)
      expect(coldFetch).not.toHaveBeenCalled()
    })

    it('falls back silently to stale snapshot or defaults on upstream failure / missing token', async () => {
      let fail = false
      let nowMs = 10_000
      const fetchMock = vi.fn(async () => {
        if (fail) throw new Error('network_down')
        return new Response(JSON.stringify({ flags: sampleFlags }), { status: 200 })
      })

      const client = createEdgeFlagsClient({
        baseUrl: 'https://console.aisaaskit.app',
        projectId: 'proj-1',
        env: 'production',
        token: 'tok',
        ttlMs: 5_000,
        fetchImpl: fetchMock as unknown as typeof fetch,
        now: () => nowMs,
      })

      expect(await client.isEnabled('beta_ui', 'u1')).toBe(true)
      fail = true
      nowMs += 10_000
      // Stale snapshot survives network failure
      expect(await client.isEnabled('beta_ui', 'u1')).toBe(true)

      // Missing token falls back cleanly to defaults without fetching
      const offlineFetch = vi.fn()
      const offlineClient = createEdgeFlagsClient({
        projectId: 'proj-1',
        env: 'production',
        fetchImpl: offlineFetch as unknown as typeof fetch,
        defaults: { fallback_flag: { enabled: true, variant: 'v_def', reason: 'default' } },
      })
      expect(await offlineClient.variant('fallback_flag', 'u1')).toBe('v_def')
      expect(await offlineClient.isEnabled('unknown_flag', 'u1')).toBe(false)
      expect(offlineFetch).not.toHaveBeenCalled()
    })
  })

  describe('assignExperimentCookie & readExperimentCookie', () => {
    it('assigns and preserves sticky buckets across requests with zero jitter', () => {
      const first = assignExperimentCookie({
        flags: {
          hero_cta: { enabled: true, variant: 'treatment' },
          paywall_copy: { enabled: true, variant: 'v2' },
        },
      })
      expect(first.changed).toBe(true)
      expect(first.assignments).toEqual({ hero_cta: 'treatment', paywall_copy: 'v2' })
      expect(first.setCookieHeader).toContain(`${DEFAULT_EXPERIMENT_COOKIE_NAME}=`)
      expect(first.setCookieHeader).toContain('SameSite=Lax')
      expect(first.setCookieHeader).toContain('Secure')

      const reqWithCookie = new Request('https://example.com/pricing', {
        headers: { cookie: `${first.cookieName}=${first.cookieValue}; other=1` },
      })
      expect(readExperimentCookie(reqWithCookie)).toEqual({
        hero_cta: 'treatment',
        paywall_copy: 'v2',
      })

      // Even if a re-evaluation proposes a different variant, sticky cookie keeps original bucket!
      const second = assignExperimentCookie({
        request: reqWithCookie,
        flags: {
          hero_cta: { enabled: true, variant: 'control' },
          paywall_copy: { enabled: true, variant: 'v2' },
        },
      })
      expect(second.assignments).toEqual({ hero_cta: 'treatment', paywall_copy: 'v2' })
      expect(second.changed).toBe(false)

      // activeKeys prunes retired experiments cleanly
      const pruned = assignExperimentCookie({
        request: reqWithCookie,
        flags: { hero_cta: { enabled: true, variant: 'control' } },
        activeKeys: ['hero_cta'],
      })
      expect(pruned.assignments).toEqual({ hero_cta: 'treatment' })
      expect(pruned.changed).toBe(true)
    })

    it('rejects prototype pollution keys and CRLF header injection', () => {
      const maliciousCookie = `${DEFAULT_EXPERIMENT_COOKIE_NAME}=${encodeURIComponent(
        JSON.stringify({ __proto__: 'evil', constructor: 'bad', safe_exp: 'v1' }),
      )}`
      const parsed = readExperimentCookie(maliciousCookie)
      expect(parsed).toEqual({ safe_exp: 'v1' })
      expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(false)

      expect(() =>
        assignExperimentCookie({
          flags: { a: '1' },
          path: '/\r\nSet-Cookie: evil=1',
        }),
      ).toThrow()
    })
  })

  describe('buildZeroClsFlagBootstrapScript (XSS hardening)', () => {
    it('escapes </script>, HTML injection, and U+2028/U+2029 payloads safely while preserving exact runtime values', () => {
      const payload = `</script><script>alert("xss")</script><!-- -->&\u2028\u2029'\"`
      const boot = buildZeroClsFlagBootstrapScript(
        {
          'hero/cta" onmouseover="alert(1)': { enabled: true, variant: payload },
          pricing_v2: { enabled: true, variant: 'annual_first' },
          disabled_flag: { enabled: false, variant: 'ignored' },
        },
        {
          nonce: 'abc" onload="evil()',
        },
      )

      // Must NEVER contain raw closing </script> inside script body
      const scriptBodyCount = boot.scriptTag.match(/<\/script>/gi)?.length ?? 0
      expect(scriptBodyCount).toBe(1)
      expect(boot.inlineScript).not.toContain('</script>')
      expect(boot.inlineScript).not.toContain('<')
      expect(boot.inlineScript).not.toContain('>')
      expect(boot.inlineScript).not.toContain('\u2028')
      expect(boot.inlineScript).not.toContain('\u2029')

      // HTML attributes must be sanitized and HTML-escaped
      expect(boot.htmlAttributes['data-exp-pricing-v2']).toBe('annual_first')
      expect(boot.htmlAttributes['data-exp-disabled-flag']).toBe('off')
      expect(boot.htmlAttributesString).not.toContain('<script>')
      expect(boot.scriptTag).toContain('nonce="abc&quot; onload=&quot;evil()"')

      // Verify generated inline script executes cleanly and sets exact values on window & documentElement
      const attrs = new Map<string, string>()
      const fakeWindow: Record<string, unknown> = {}
      const fakeDocument = {
        documentElement: {
          setAttribute: (k: string, v: string) => attrs.set(k, v),
        },
      }
      const run = new Function('window', 'document', boot.inlineScript)
      run(fakeWindow, fakeDocument)
      expect((fakeWindow.__AISAAS_FLAGS__ as Record<string, string>)['pricing_v2']).toBe(
        'annual_first',
      )
      expect(
        (fakeWindow.__AISAAS_FLAGS__ as Record<string, string>)['hero/cta" onmouseover="alert(1)'],
      ).toBe(payload)
      expect(attrs.get('data-exp-pricing-v2')).toBe('annual_first')
    })

    it('rejects unsafe globalName identifiers', () => {
      expect(() =>
        buildZeroClsFlagBootstrapScript({ a: '1' }, { globalName: 'x;alert(1)//' }),
      ).toThrow()
    })
  })

  describe('queueFlagExposure & createFlagExposureQueue', () => {
    it('deduplicates repeated exposures, auto-tags QA traffic, and batches to /events/batch', async () => {
      const sentBodies: unknown[] = []
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { events: Array<{ event_id: string }> }
        sentBodies.push(body)
        return new Response(
          JSON.stringify({
            accepted: body.events.map((e) => e.event_id),
            duplicates: [],
            rejected: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      })

      const queue = createFlagExposureQueue({
        baseUrl: 'https://console.aisaaskit.app',
        projectId: 'proj-1',
        env: 'production',
        token: 'tok-events',
        fetchImpl: fetchMock as unknown as typeof fetch,
      })

      const humanReq = new Request('https://site.com/pricing')
      const qaReq = new Request('https://site.com/pricing?utm_source=qa', {
        headers: { 'x-aisaas-qa': '1' },
      })

      // First exposure queued; duplicate suppressed
      expect(
        queueFlagExposure(queue, {
          flagKey: 'hero_cta',
          actorKey: 'anon:v1',
          enabled: true,
          variant: 'treatment',
          request: humanReq,
        }),
      ).toBe(true)
      expect(
        queueFlagExposure(queue, {
          flagKey: 'hero_cta',
          actorKey: 'anon:v1',
          enabled: true,
          variant: 'treatment',
          request: humanReq,
        }),
      ).toBe(false)

      // QA request exposure is tagged with is_internal: true & traffic: 'internal'
      expect(
        queueFlagExposure(queue, {
          flagKey: 'hero_cta',
          actorKey: 'anon:qa_bot',
          enabled: true,
          variant: 'control',
          request: qaReq,
        }),
      ).toBe(true)

      expect(queue.pendingCount()).toBe(2)

      const waitUntilPromises: Promise<unknown>[] = []
      const receipt = await queue.flush({ waitUntil: (p) => waitUntilPromises.push(p) })
      expect(receipt.ok).toBe(true)
      expect(receipt.accepted).toBe(2)
      expect(queue.pendingCount()).toBe(0)
      expect(waitUntilPromises).toHaveLength(1)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://console.aisaaskit.app/v1/projects/proj-1/environments/production/events/batch',
      )

      const batch = (sentBodies[0] as { events: Array<Record<string, unknown>> }).events
      expect(batch).toHaveLength(2)
      expect(batch[0]).toMatchObject({
        event_name: 'flag_exposed',
        is_internal: false,
        traffic: 'human',
        path: '/pricing',
        props: { flag_key: 'hero_cta', enabled: true, variant: 'treatment' },
      })
      expect(batch[1]).toMatchObject({
        event_name: 'flag_exposed',
        is_internal: true,
        traffic: 'internal',
        utm_source: 'qa',
        props: { flag_key: 'hero_cta', enabled: true, variant: 'control', qa_isolated: true },
      })
    })
  })
})
