import { describe, expect, it, vi } from 'vitest'
import { createFlagClient, pickRouteByVariant, routeModelByFlag } from '../flags.js'
import {
  actorFromBetterAuth,
  actorFromClerk,
  actorFromGenericJwtClaims,
  actorFromSupabase,
} from '../auth-bridge.js'

const ok = (flags: unknown) => new Response(JSON.stringify({ flags }), { status: 200 })
const mk = (fetchImpl: any, extra = {}) => {
  let t = 0
  const c = createFlagClient({
    baseUrl: 'https://f.x/',
    projectId: 'p1',
    env: 'prod',
    token: 'test-token',
    fetchImpl,
    now: () => t,
    ...extra,
  })
  return { c, tick: (ms: number) => (t += ms) }
}

describe('flag client', () => {
  it('caches, expires, posts correct body', async () => {
    const f = vi.fn(async () => ok({ a: { enabled: true, variant: 'v', reason: 'r' } }))
    const { c, tick } = mk(f, { token: 'tk' })
    expect(await c.isEnabled('a', 'u1')).toBe(true)
    expect(await c.variant('a', 'u1')).toBe('v')
    expect(f).toHaveBeenCalledTimes(1)
    const [url, init] = f.mock.calls[0] as any
    expect(url).toBe('https://f.x/v1/projects/p1/environments/prod/flags/evaluate')
    expect(JSON.parse(init.body)).toMatchObject({ actor_key: 'u1', keys: ['a'] })
    expect(init.headers.authorization).toBe('Bearer tk')
    tick(30_001)
    await c.isEnabled('a', 'u1')
    expect(f).toHaveBeenCalledTimes(2)
    c.refresh()
    await c.isEnabled('a', 'u1')
    expect(f).toHaveBeenCalledTimes(3)
  })
  it('serves stale on error, defaults, kill switch', async () => {
    let fail = false
    const f = vi.fn(async () => {
      if (fail) throw new Error('net')
      return ok({ a: { enabled: true, variant: 'x' } })
    })
    const { c, tick } = mk(f)
    await c.evaluate('u', {}, ['a'])
    fail = true
    tick(60_000)
    expect((await c.evaluate('u', {}, ['a'])).a.enabled).toBe(true)
    const d = mk(async () => new Response('', { status: 500 }), { defaults: { b: { enabled: true } } })
    expect(await d.c.isEnabled('b', 'u')).toBe(true)
    expect(await d.c.isEnabled('zzz', 'u')).toBe(false)
  })
  it('routes by variant', async () => {
    const t = (m: string) => ({ primary: { provider: 'p', model: m } as any, fallbacks: [] })
    const routes = { base: t('a'), big: t('b') }
    expect(pickRouteByVariant(routes, 'big')).toBe(routes.big)
    expect(pickRouteByVariant(routes, 'nope')).toBeUndefined()
    const { c } = mk(async () => ok({ m: { enabled: true, variant: 'big' } }))
    expect((await routeModelByFlag(routes, c, 'm', 'u', 'base')).key).toBe('big')
    const off = mk(async () => ok({ m: { enabled: false, variant: 'big' } }))
    expect((await routeModelByFlag(routes, off.c, 'm', 'u', 'base')).key).toBe('base')
  })

  it('deduplicates concurrent inflight requests for the same cache key', async () => {
    let resolveFirst!: (res: Response) => void
    const firstPromise = new Promise<Response>((resolve) => {
      resolveFirst = resolve
    })
    const f = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { actor_key: string; keys?: string[] }
      if (body.actor_key === 'u1' && body.keys?.[0] === 'exp') {
        return firstPromise
      }
      return Promise.resolve(ok({ other: { enabled: false, variant: null, reason: 'off' } }))
    })

    const { c } = mk(f)
    const p1 = c.isEnabled('exp', 'u1')
    const p2 = c.variant('exp', 'u1')
    const p3 = c.evaluate('u1', {}, ['exp'])
    const pOther = c.isEnabled('other', 'u2')

    // u1/exp shares 1 inflight fetch; u2/other triggers its own fetch
    expect(f).toHaveBeenCalledTimes(2)

    resolveFirst(ok({ exp: { enabled: true, variant: 'v2', reason: 'rollout' } }))
    const [enabled, variant, map, otherEnabled] = await Promise.all([p1, p2, p3, pOther])
    expect(enabled).toBe(true)
    expect(variant).toBe('v2')
    expect(map.exp).toEqual({ enabled: true, variant: 'v2', reason: 'rollout' })
    expect(otherEnabled).toBe(false)
    expect(f).toHaveBeenCalledTimes(2)
  })

  it('invokes onExpose once per unique (actorKey, flagKey, enabled, variant) and resets on refresh()', async () => {
    let version = 1
    const f = vi.fn(async () =>
      version === 1
        ? ok({ exp: { enabled: true, variant: 'control', reason: 'rule_a' } })
        : ok({ exp: { enabled: true, variant: 'treatment', reason: 'rule_b' } }),
    )
    const exposures: Array<{
      flagKey: string
      enabled: boolean
      variant: string | null
      actorKey: string
      reason?: string
    }> = []
    const onExpose = vi.fn((exp) => {
      exposures.push(exp)
    })

    const { c, tick } = mk(f, { onExpose })

    // Raw evaluate() does NOT trigger onExpose
    await c.evaluate('u1', {}, ['exp'])
    expect(onExpose).toHaveBeenCalledTimes(0)

    // isEnabled() + variant() for same (actorKey, flagKey, enabled, variant) fire onExpose only once
    expect(await c.isEnabled('exp', 'u1')).toBe(true)
    expect(await c.variant('exp', 'u1')).toBe('control')
    expect(await c.isEnabled('exp', 'u1')).toBe(true)
    expect(exposures).toEqual([
      { flagKey: 'exp', enabled: true, variant: 'control', actorKey: 'u1', reason: 'rule_a' },
    ])

    // Different actor triggers a new exposure
    expect(await c.isEnabled('exp', 'u2')).toBe(true)
    expect(exposures).toHaveLength(2)
    expect(exposures[1].actorKey).toBe('u2')

    // After TTL expires and server returns a new variant, new (actorKey, flagKey, enabled, variant) fires
    version = 2
    tick(30_001)
    expect(await c.variant('exp', 'u1')).toBe('treatment')
    expect(exposures).toHaveLength(3)
    expect(exposures[2]).toEqual({
      flagKey: 'exp',
      enabled: true,
      variant: 'treatment',
      actorKey: 'u1',
      reason: 'rule_b',
    })

    // refresh() clears deduplication set so same tuple fires again
    c.refresh()
    expect(await c.isEnabled('exp', 'u1')).toBe(true)
    expect(exposures).toHaveLength(4)
    expect(exposures[3].variant).toBe('treatment')

    // Throwing inside onExpose never breaks flag resolution
    const { c: safeClient } = mk(
      async () => ok({ flagA: { enabled: true, variant: 'v1' } }),
      {
        onExpose: () => {
          throw new Error('telemetry_failed')
        },
      },
    )
    expect(await safeClient.isEnabled('flagA', 'u1')).toBe(true)
  })

  it('short-circuits to defaults without calling fetch when token or baseUrl is missing (and supports serviceBinding)', async () => {
    const spyFetch = vi.fn(async () => ok({ remote: { enabled: true, variant: 'v1' } }))

    // 1. token undefined -> never fetches, returns defaults / kill-switch
    const noToken = createFlagClient({
      baseUrl: 'https://dash.example.com',
      projectId: 'p1',
      env: 'sandbox',
      token: undefined,
      fetchImpl: spyFetch as any,
      defaults: { local_feat: { enabled: true, variant: 'beta', reason: 'default' } },
    })
    expect(await noToken.evaluate('u1')).toEqual({
      local_feat: { enabled: true, variant: 'beta', reason: 'default' },
    })
    expect(await noToken.isEnabled('local_feat', 'u1')).toBe(true)
    expect(await noToken.variant('local_feat', 'u1')).toBe('beta')
    expect(await noToken.isEnabled('missing_flag', 'u1')).toBe(false)
    expect(spyFetch).not.toHaveBeenCalled()

    // 2. blank whitespace token -> never fetches
    const blankToken = createFlagClient({
      baseUrl: 'https://dash.example.com',
      projectId: 'p1',
      env: 'sandbox',
      token: '   ',
      fetchImpl: spyFetch as any,
      defaults: { feat: { enabled: true } },
    })
    expect(await blankToken.isEnabled('feat', 'u1')).toBe(true)
    expect(spyFetch).not.toHaveBeenCalled()

    // 3. empty/undefined baseUrl without serviceBinding -> never fetches
    const noBaseUrl = createFlagClient({
      baseUrl: '',
      projectId: 'p1',
      env: 'sandbox',
      token: 'tk',
      fetchImpl: spyFetch as any,
      defaults: { feat: { enabled: true, variant: 'v_def' } },
    })
    expect(await noBaseUrl.variant('feat', 'u1')).toBe('v_def')
    expect(spyFetch).not.toHaveBeenCalled()

    // 4. serviceBinding without baseUrl + valid token -> uses serviceBinding.fetch
    const bindingFetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        ok({ bound_flag: { enabled: true, variant: 'edge' } }),
    )
    const boundClient = createFlagClient({
      projectId: 'p1',
      env: 'sandbox',
      token: 'tk_bound',
      serviceBinding: { fetch: bindingFetch as any },
    })
    expect(await boundClient.variant('bound_flag', 'u1')).toBe('edge')
    expect(bindingFetch).toHaveBeenCalledTimes(1)
    expect(bindingFetch.mock.calls[0][0]).toBe(
      'https://dashboard.internal/v1/projects/p1/environments/sandbox/flags/evaluate',
    )

    // 5. serviceBinding with missing token -> still short-circuits
    const boundNoToken = createFlagClient({
      projectId: 'p1',
      env: 'sandbox',
      serviceBinding: { fetch: bindingFetch as any },
      defaults: { bound_flag: { enabled: false } },
    })
    expect(await boundNoToken.isEnabled('bound_flag', 'u1')).toBe(false)
    expect(bindingFetch).toHaveBeenCalledTimes(1)
  })
})

describe('auth bridge', () => {
  it('better-auth', () => {
    const a = actorFromBetterAuth({
      user: { id: 'u1', email: 'e@x' },
      session: { activeOrganizationId: 'o1' },
      member: { role: 'owner' },
    })
    expect(a).toMatchObject({ key: 'user:u1', role: 'user', plan: 'free', tenant: { id: 'o1', kind: 'org', role: 'owner' } })
    expect(actorFromBetterAuth({ user: { id: 'u2' } }).tenant).toBeUndefined()
  })
  it('clerk', () => {
    const a = actorFromClerk({ userId: 'c1', orgId: 'o', orgRole: 'org:admin' })
    expect(a.tenant).toEqual({ id: 'o', kind: 'org', role: 'admin' })
    expect(actorFromClerk({ userId: 'c2' }).tenant).toBeUndefined()
  })
  it('supabase', () => {
    const a = actorFromSupabase({ id: 's', email: 'a@b', app_metadata: { role: 'admin', plan: 'pro', org_id: 'o' } })
    expect(a).toMatchObject({ role: 'admin', plan: 'pro', tenant: { id: 'o', role: 'member' } })
  })
  it('generic jwt', () => {
    const a = actorFromGenericJwtClaims({ uid: '9', tier: 'team' }, { userId: 'uid', plan: 'tier' })
    expect(a).toMatchObject({ key: 'user:9', plan: 'team' })
    expect(() => actorFromGenericJwtClaims({})).toThrow()
  })
})
