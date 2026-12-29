import { describe, expect, it, vi } from 'vitest'
import {
  OAUTH_UTM_COOKIE_NAME,
  buildClearOAuthUtmCookieHeader,
  buildOAuthUtmSetCookieHeader,
  createCreditsLedger,
  extractOAuthAttributionFromRequest,
  hasPaidQuotaBypass,
  parseOAuthUtmCookie,
  recordOAuthSignIn,
  safeFetchWithAllowlist,
  withCreditReservation,
} from '../index.js'
import { createCommerce } from '../commerce.js'

describe('Cross-site SDK primitives (@aisaaskit/kit)', () => {
  describe('1. safeFetchWithAllowlist (CF Workers redirect:manual + strict https & IP guard)', () => {
    it('rejects empty allowlists fail-closed', async () => {
      await expect(
        safeFetchWithAllowlist('https://api.example.com/v1', {
          allowedHosts: [],
          fetchImpl: async () => new Response('never'),
        }),
      ).rejects.toThrow(/non-empty allowedHosts/i)
    })

    it('forces redirect: manual, validates https + allowlist per hop, and blocks non-allowlisted or private redirects', async () => {
      const seenRedirects: Array<RequestRedirect | undefined> = []
      const mockFetch: typeof fetch = async (input, init) => {
        seenRedirects.push(init?.redirect)
        const url = String(input)
        if (url === 'https://api.example.com/start') {
          return new Response('redirecting', {
            status: 302,
            headers: { location: 'https://sub.example.com/final' },
          })
        }
        if (url === 'https://sub.example.com/final') {
          return new Response('ok-final', { status: 200 })
        }
        if (url === 'https://api.example.com/to-evil') {
          return new Response('', {
            status: 302,
            headers: { location: 'https://evil.other.com/steal' },
          })
        }
        if (url === 'https://api.example.com/to-imds') {
          return new Response('', {
            status: 302,
            headers: { location: 'http://169.254.169.254/latest/meta-data/' },
          })
        }
        return new Response('unexpected', { status: 500 })
      }

      const res = await safeFetchWithAllowlist(
        'https://api.example.com/start',
        { allowedHosts: ['api.example.com', '*.example.com'], fetchImpl: mockFetch },
      )
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('ok-final')
      expect(seenRedirects).toEqual(['manual', 'manual'])

      // Blocks redirect to host outside allowlist
      await expect(
        safeFetchWithAllowlist(
          'https://api.example.com/to-evil',
          { allowedHosts: ['api.example.com', '*.example.com'], fetchImpl: mockFetch },
        ),
      ).rejects.toThrow(/allowedHosts/i)

      // Blocks redirect to AWS metadata IP
      await expect(
        safeFetchWithAllowlist(
          'https://api.example.com/to-imds',
          { allowedHosts: ['api.example.com', '169.254.169.254'], fetchImpl: mockFetch },
        ),
      ).rejects.toThrow(/Blocked/i)
    })

    it('blocks plain http:// and private/loopback/metadata IPv4 & IPv6 literals even if listed in allowedHosts', async () => {
      const neverFetch: typeof fetch = async () => {
        throw new Error('fetch should never be invoked')
      }
      const blockedTargets = [
        'http://api.example.com/insecure',
        'https://169.254.169.254/latest/meta-data/',
        'https://127.0.0.1/admin',
        'https://10.0.0.5/internal',
        'https://172.16.0.10/internal',
        'https://192.168.1.1/router',
        'https://[::1]/loopback',
        'https://[fc00::1]/ula',
        'https://[fd12:3456::1]/ula',
      ]
      for (const target of blockedTargets) {
        await expect(
          safeFetchWithAllowlist(target, {
            allowedHosts: [
              'api.example.com',
              '169.254.169.254',
              '127.0.0.1',
              '10.0.0.5',
              '172.16.0.10',
              '192.168.1.1',
              '::1',
              'fc00::1',
              'fd12:3456::1',
            ],
            fetchImpl: neverFetch,
          }),
        ).rejects.toThrow()
      }
    })
  })

  describe('2. OAuth cross-redirect attribution/QA passthrough & recordOAuthSignIn', () => {
    it('extracts UTM + QA markers from direct query, embedded next param, or QA headers and roundtrips via oauth_utm cookie', () => {
      const startReq = new Request(
        'https://app.example.com/api/auth/google?utm_source=google&utm_medium=cpc&utm_campaign=launch&next=%2Ftool%3Fqa%3D1',
      )
      const attr = extractOAuthAttributionFromRequest(startReq)
      expect(attr).toEqual({
        utm_source: 'google',
        utm_medium: 'cpc',
        utm_campaign: 'launch',
        qa: true,
      })

      const setCookie = buildOAuthUtmSetCookieHeader(attr!, { secure: true })
      expect(setCookie).toContain(`${OAUTH_UTM_COOKIE_NAME}=`)
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('SameSite=Lax')
      expect(setCookie).toContain('Max-Age=600')
      expect(setCookie).toContain('Secure')

      const cookiePair = setCookie.split(';')[0]!
      const callbackReq = new Request('https://app.example.com/api/auth/google/callback?code=abc', {
        headers: { cookie: `other=1; ${cookiePair}` },
      })
      expect(parseOAuthUtmCookie(callbackReq)).toEqual(attr)

      const clearCookie = buildClearOAuthUtmCookieHeader()
      expect(clearCookie).toContain(`${OAUTH_UTM_COOKIE_NAME}=`)
      expect(clearCookie).toContain('Max-Age=0')
    })

    it('recordOAuthSignIn restores UTM attribution and QA isolation from oauth_utm cookie on callback', async () => {
      const qaSetCookie = buildOAuthUtmSetCookieHeader({
        utm_source: 'qa',
        utm_medium: 'patrol',
        utm_campaign: 'smoke',
        first_touch_utm_source: 'qa',
        qa: true,
      })
      const cookiePair = qaSetCookie.split(';')[0]!
      const callbackReq = new Request('https://app.example.com/api/auth/google/callback?code=xyz', {
        headers: { cookie: cookiePair },
      })

      const recorded: Array<Record<string, unknown>> = []
      const res = await recordOAuthSignIn({
        projectId: 'demo-app',
        env: 'production',
        userId: 'usr_123',
        provider: 'google',
        isNewUser: true,
        request: callbackReq,
        sink: (ev) => {
          recorded.push(ev as unknown as Record<string, unknown>)
        },
      })

      expect(res.ok).toBe(true)
      expect(recorded).toHaveLength(1)
      expect(recorded[0]).toMatchObject({
        event_name: 'signed_in',
        actor_key: 'user:usr_123',
        utm_source: 'qa',
        first_touch_utm_source: 'qa',
        is_internal: true,
        traffic: 'internal',
        props: {
          utm_medium: 'patrol',
          utm_campaign: 'smoke',
          provider: 'google',
          is_new_user: true,
        },
      })
    })

    it('commerce Google OAuth flow persists oauth-utm cookie across redirect and forwards attribution to signed_in analytics', async () => {
      const recordedEvents: Array<{ name: string; props: Record<string, unknown> }> = []
      const dbStmts: string[] = []
      const fakeDb = {
        prepare: (sql: string) => ({
          bind: (..._vals: unknown[]) => ({
            run: async () => ({}),
            first: async () => null,
            all: async () => ({ results: [] }),
            _sql: sql,
          }),
          run: async () => ({}),
          first: async () => null,
          all: async () => ({ results: [] }),
          _sql: sql,
        }),
        batch: async (stmts: unknown[]) => {
          for (const s of stmts as Array<{ _sql?: string }>) {
            if (s?._sql) dbStmts.push(s._sql)
          }
          return []
        },
      }

      const routes = new Map<string, (c: unknown) => Promise<Response>>()
      const fakeApp = {
        get: (p: string, h: (c: unknown) => Promise<Response>) => {
          routes.set(`GET ${p}`, h)
        },
        post: (p: string, h: (c: unknown) => Promise<Response>) => {
          routes.set(`POST ${p}`, h)
        },
        patch: (p: string, h: (c: unknown) => Promise<Response>) => {
          routes.set(`PATCH ${p}`, h)
        },
        delete: (p: string, h: (c: unknown) => Promise<Response>) => {
          routes.set(`DELETE ${p}`, h)
        },
        use: () => {},
        all: () => {},
      }

      const commerce = createCommerce({
        appName: 'Demo',
        domain: 'demo.example.com',
        plans: [{ id: 'pro', name: 'Pro', priceEnvVar: 'PADDLE_PRO_PRICE_ID' } as any],
        analytics: {
          recordEvent: (_c, name, props) => {
            recordedEvents.push({ name, props })
            return fakeDb.prepare('INSERT INTO events').bind()
          },
        },
      })
      commerce.register(fakeApp as any)

      const env = {
        GOOGLE_CLIENT_ID: 'cid',
        GOOGLE_CLIENT_SECRET: 'csec',
        ENVIRONMENT: 'production',
        DB: fakeDb,
      }

      const makeCtx = (url: string, cookieHeader = '') => {
        const resHeaders = new Headers()
        const u = new URL(url)
        return {
          env,
          req: {
            url,
            method: 'GET',
            header: (k: string) => (k.toLowerCase() === 'cookie' ? cookieHeader : undefined),
            query: (k?: string) => (k ? u.searchParams.get(k) ?? undefined : Object.fromEntries(u.searchParams)),
            text: async () => '',
            json: async () => ({}),
          },
          header: (k: string, v: string, opts?: { append?: boolean }) => {
            if (opts?.append || k.toLowerCase() === 'set-cookie') resHeaders.append(k, v)
            else resHeaders.set(k, v)
          },
          json: (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), { status, headers: resHeaders }),
          redirect: (loc: string, status = 302) => {
            resHeaders.set('location', loc)
            return new Response(null, { status, headers: resHeaders })
          },
        }
      }

      const startHandler = routes.get('GET /api/auth/google')!
      const startRes = await startHandler(
        makeCtx('https://demo.example.com/api/auth/google?utm_source=qa&utm_campaign=e2e&next=%2Faccount'),
      )
      expect(startRes.status).toBe(302)
      const setCookies =
        typeof startRes.headers.getSetCookie === 'function'
          ? startRes.headers.getSetCookie()
          : [startRes.headers.get('set-cookie') ?? '']
      expect(setCookies.some((c) => c.startsWith('__Host-oauth-utm='))).toBe(true)

      const authLoc = new URL(startRes.headers.get('location')!)
      const state = authLoc.searchParams.get('state')!
      const cookieJar = setCookies.map((c) => c.split(';')[0]).join('; ')

      const origFetch = globalThis.fetch
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input)
        if (u === 'https://oauth2.googleapis.com/token') {
          return Response.json({ access_token: 'tok-1' })
        }
        if (u === 'https://openidconnect.googleapis.com/v1/userinfo') {
          return Response.json({ sub: 'sub-1', email_verified: true, email: 'qa@example.com' })
        }
        throw new Error(`unexpected fetch ${u}`)
      }) as unknown as typeof fetch

      try {
        const cbHandler = routes.get('GET /api/auth/google/callback')!
        const cbRes = await cbHandler(
          makeCtx(
            `https://demo.example.com/api/auth/google/callback?code=code1&state=${encodeURIComponent(state)}`,
            cookieJar,
          ),
        )
        expect(cbRes.status).toBe(302)
        expect(recordedEvents).toHaveLength(1)
        expect(recordedEvents[0]).toEqual({
          name: 'signed_in',
          props: {
            utm_source: 'qa',
            utm_campaign: 'e2e',
            qa: true,
          },
        })
      } finally {
        globalThis.fetch = origFetch
      }
    })
  })

  describe('3. Credits atomic withCreditReservation & hasPaidQuotaBypass (mem-5b5d67d074a1)', () => {
    it('withCreditReservation settles actual lower cost (auto-refunds delta) and releases full reservation on error', async () => {
      const ledger = createCreditsLedger()
      await ledger.init()
      await ledger.grant({
        accountId: 'acc_1',
        source: 'topup_pack',
        sourceRef: 'ord_1',
        amount: 20,
      })

      // 1. Reserve 10, actual usage 4 -> 6 automatically refunded, balance becomes 16
      const ok = await withCreditReservation(
        ledger,
        {
          operationId: 'op_partial_1',
          accountId: 'acc_1',
          feature: 'ai_audit',
          amount: 10,
          resolveActualAmount: (r: { tokensUsed: number }) => r.tokensUsed,
        },
        async () => ({ tokensUsed: 4 }),
      )
      expect(ok.result).toEqual({ tokensUsed: 4 })
      expect(ok.commit.settledAmount).toBe(4)
      expect(ok.commit.refundedReserveAmount).toBe(6)
      expect((await ledger.getBalance('acc_1')).available).toBe(16)

      // 2. Reserve 10, handler throws -> reservation released, balance remains 16 and original error rethrown
      await expect(
        withCreditReservation(
          ledger,
          {
            operationId: 'op_fail_1',
            accountId: 'acc_1',
            feature: 'ai_audit',
            amount: 10,
            releaseReason: 'upstream_timeout',
          },
          async () => {
            throw new Error('upstream boom')
          },
        ),
      ).rejects.toThrow('upstream boom')

      const balAfterFail = await ledger.getBalance('acc_1')
      expect(balAfterFail.available).toBe(16)
      expect(balAfterFail.reserved).toBe(0)
      const released = await ledger.getReservation('op_fail_1')
      expect(released?.status).toBe('released')
    })

    it('hasPaidQuotaBypass lifts caps immediately for paid/pass/credit-pack accounts and blocks canceled/free accounts', () => {
      expect(hasPaidQuotaBypass(null)).toBe(false)
      expect(hasPaidQuotaBypass({ pro: false, plan: 'free', availableCredits: 0 })).toBe(false)
      expect(hasPaidQuotaBypass({ pro: true })).toBe(true)
      expect(hasPaidQuotaBypass({ pro: 1 })).toBe(true)
      expect(hasPaidQuotaBypass({ plan: 'pro_monthly' })).toBe(true)
      expect(hasPaidQuotaBypass({ plan: 'free', hasActivePass: true })).toBe(true)
      expect(hasPaidQuotaBypass({ plan: 'free', availableCredits: 5, minCreditsRequired: 2 })).toBe(true)
      expect(hasPaidQuotaBypass({ plan: 'free', availableCredits: 1, minCreditsRequired: 2 })).toBe(false)
      // Canceled/expired subscription without active pass or credits must NOT bypass
      expect(
        hasPaidQuotaBypass({
          pro: true,
          plan: 'pro_monthly',
          subscriptionStatus: 'canceled',
          availableCredits: 0,
        }),
      ).toBe(false)
      // Canceled subscription with remaining permanent top-up credits still bypasses free cap
      expect(
        hasPaidQuotaBypass({
          pro: false,
          plan: 'free',
          subscriptionStatus: 'canceled',
          availableCredits: 10,
        }),
      ).toBe(true)
      // Active/trialing subscription on paid plan bypasses immediately
      expect(
        hasPaidQuotaBypass({
          plan: 'starter',
          subscriptionStatus: 'active',
        }),
      ).toBe(true)
      expect(
        hasPaidQuotaBypass({
          plan: 'free',
          subscriptionStatus: 'active',
        }),
      ).toBe(false)
    })
  })
})
