import { afterEach, describe, expect, it } from 'vitest'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type KeyValueStore,
} from '../adapters.js'
import { InMemoryAnonymousClaimRepository, signVisitorCookieValue } from '../auth.js'
import { DualBucketRateLimiter } from '../entitlements.js'
import {
  BUILTIN_DISPOSABLE_EMAIL_DOMAINS,
  buildTrialAbuseSchemaStatements,
  canonicalizeEmailForAntiAbuse,
  computeSoftFingerprint,
  createAntiAbuseMiddleware,
  createTrialAbuseGuard,
  isDisposableEmail,
  verifyTurnstileToken,
} from '../shield.js'

function createMemoryKv(): KeyValueStore {
  const store = new Map<string, string>()
  return {
    async get(key: string) {
      return store.get(key) ?? null
    },
    async put(key: string, value: string) {
      store.set(key, value)
    },
    async delete(key: string) {
      store.delete(key)
    },
  }
}

interface NodeSqliteStatement {
  run(...params: unknown[]): { changes: number | bigint }
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): Record<string, unknown>[]
}

interface NodeSqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): NodeSqliteStatement
  close(): void
}

async function createMockD1(): Promise<{ d1: D1DatabaseLike; close: () => void }> {
  const modName = 'node:sqlite'
  const mod = (await import(modName)) as {
    DatabaseSync: new (path: string) => NodeSqliteDatabase
  }
  const db = new mod.DatabaseSync(':memory:')
  const makeStmt = (query: string, bound: unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return makeStmt(query, values)
    },
    async all<T = Record<string, unknown>>() {
      return { results: db.prepare(query).all(...bound) as T[] }
    },
    async first<T = Record<string, unknown>>() {
      return (db.prepare(query).get(...bound) as T | undefined) ?? null
    },
    async run() {
      const res = db.prepare(query).run(...bound)
      return { success: true, meta: { changes: Number(res.changes) } }
    },
  })
  return {
    d1: {
      prepare: (query: string) => makeStmt(query),
      async exec(query: string) {
        db.exec(query)
      },
    },
    close: () => db.close(),
  }
}

describe('@aisaaskit/kit/shield', () => {
  describe('verifyTurnstileToken (fail-closed)', () => {
    it('succeeds when siteverify returns success=true and hostname/action match', async () => {
      let capturedBody = ''
      const res = await verifyTurnstileToken('valid_tok_123', {
        secretKey: 'sec_live_123',
        remoteIp: '203.0.113.10',
        expectedHostname: ['app.example.com', 'www.example.com'],
        expectedAction: 'signup',
        fetchImpl: async (_url, init) => {
          capturedBody = String(init?.body ?? '')
          return new Response(
            JSON.stringify({
              success: true,
              hostname: 'APP.EXAMPLE.COM',
              action: 'signup',
              challenge_ts: '2026-12-31T15:00:00.000Z',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
      })

      expect(res.success).toBe(true)
      expect(res.hostname).toBe('APP.EXAMPLE.COM')
      expect(res.action).toBe('signup')
      expect(capturedBody).toContain('secret=sec_live_123')
      expect(capturedBody).toContain('response=valid_tok_123')
      expect(capturedBody).toContain('remoteip=203.0.113.10')
    })

    it('fails closed on missing token, missing secret, hostname mismatch, HTTP errors, and network failures', async () => {
      expect((await verifyTurnstileToken('', { secretKey: 'sec' })).reason).toBe('missing_token')
      expect((await verifyTurnstileToken('tok', { secretKey: '' })).reason).toBe(
        'missing_secret_key',
      )
      expect((await verifyTurnstileToken('a'.repeat(2049), { secretKey: 'sec' })).reason).toBe(
        'invalid_token',
      )

      const hostMismatch = await verifyTurnstileToken('tok', {
        secretKey: 'sec',
        expectedHostname: 'anglecue.app',
        fetchImpl: async () =>
          new Response(JSON.stringify({ success: true, hostname: 'evil.com' }), { status: 200 }),
      })
      expect(hostMismatch.success).toBe(false)
      expect(hostMismatch.reason).toBe('hostname_mismatch')

      const actionMismatch = await verifyTurnstileToken('tok', {
        secretKey: 'sec',
        expectedAction: 'checkout',
        fetchImpl: async () =>
          new Response(JSON.stringify({ success: true, action: 'login' }), { status: 200 }),
      })
      expect(actionMismatch.success).toBe(false)
      expect(actionMismatch.reason).toBe('action_mismatch')

      const httpErr = await verifyTurnstileToken('tok', {
        secretKey: 'sec',
        fetchImpl: async () => new Response('down', { status: 503 }),
      })
      expect(httpErr.success).toBe(false)
      expect(httpErr.reason).toBe('http_error')
      expect(httpErr.httpStatus).toBe(503)

      const netErr = await verifyTurnstileToken('tok', {
        secretKey: 'sec',
        fetchImpl: async () => {
          throw new Error('ECONNRESET')
        },
      })
      expect(netErr.success).toBe(false)
      expect(netErr.reason).toBe('network_error')

      const badJson = await verifyTurnstileToken('tok', {
        secretKey: 'sec',
        fetchImpl: async () => new Response('not-json', { status: 200 }),
      })
      expect(badJson.success).toBe(false)
      expect(badJson.reason).toBe('invalid_response')
    })
  })

  describe('canonicalizeEmailForAntiAbuse & isDisposableEmail', () => {
    it('canonicalizes Gmail/Googlemail dots & +alias and Outlook/Proton +alias', () => {
      expect(canonicalizeEmailForAntiAbuse('  J.Doe+trial1@GMAIL.com ')).toBe('jdoe@gmail.com')
      expect(canonicalizeEmailForAntiAbuse('j.o.h.n.d.o.e+promo@googlemail.com')).toBe(
        'johndoe@gmail.com',
      )
      expect(canonicalizeEmailForAntiAbuse('first.last+signup2@outlook.com')).toBe(
        'first.last@outlook.com',
      )
      expect(canonicalizeEmailForAntiAbuse('alice.smith+test@hotmail.com')).toBe(
        'alice.smith@hotmail.com',
      )
      expect(canonicalizeEmailForAntiAbuse('bob.dev+alias@proton.me')).toBe('bob.dev@proton.me')
      expect(canonicalizeEmailForAntiAbuse('bob.dev+alias@protonmail.com')).toBe(
        'bob.dev@protonmail.com',
      )
      // Custom corporate domain preserves + unless stripAllPlusAliases=true
      expect(canonicalizeEmailForAntiAbuse('team+billing@acme.io')).toBe('team+billing@acme.io')
      expect(
        canonicalizeEmailForAntiAbuse('team+billing@acme.io', { stripAllPlusAliases: true }),
      ).toBe('team@acme.io')
    })

    it('detects built-in disposable domains, subdomains, extraBlockedDomains, and allowlist overrides', () => {
      expect(BUILTIN_DISPOSABLE_EMAIL_DOMAINS.size).toBeGreaterThan(50)
      expect(isDisposableEmail('burner@mailinator.com')).toBe(true)
      expect(isDisposableEmail('user@sub.yopmail.com')).toBe(true)
      expect(isDisposableEmail('foo@10minutemail.com')).toBe(true)
      expect(isDisposableEmail('real@gmail.com')).toBe(false)
      expect(isDisposableEmail('founder@anglecue.app')).toBe(false)

      expect(
        isDisposableEmail('spam@custom-burner.xyz', {
          extraBlockedDomains: ['custom-burner.xyz'],
        }),
      ).toBe(true)
      expect(
        isDisposableEmail('qa@mailinator.com', {
          allowlistDomains: ['mailinator.com'],
        }),
      ).toBe(false)
    })
  })

  describe('createTrialAbuseGuard', () => {
    let d1Setup: { d1: D1DatabaseLike; close: () => void } | null = null

    afterEach(() => {
      d1Setup?.close()
      d1Setup = null
    })

    it('inherits consumed anonymous trials on claimAnonymousToUser and blocks Gmail alias reset (KV)', async () => {
      const kv = createMemoryKv()
      const guard = createTrialAbuseGuard(kv, {
        maxFreeTrials: 3,
        fingerprintSalt: 'site-salt',
      })

      const req = new Request('https://example.com/api/try', {
        headers: {
          'cf-connecting-ip': '198.51.100.42',
          'user-agent': 'Mozilla/5.0 TestBrowser',
          'accept-language': 'en-US',
        },
      })

      // Spoofed x-forwarded-for is ignored by default (trustForwardedHeaders: false)
      const reqSpoofedXff = new Request('https://example.com/api/try', {
        headers: {
          'x-forwarded-for': '1.2.3.4',
          'user-agent': 'Mozilla/5.0 TestBrowser',
          'accept-language': 'en-US',
        },
      })
      const reqNoXff = new Request('https://example.com/api/try', {
        headers: {
          'user-agent': 'Mozilla/5.0 TestBrowser',
          'accept-language': 'en-US',
        },
      })
      expect(await computeSoftFingerprint(reqSpoofedXff)).toBe(
        await computeSoftFingerprint(reqNoXff),
      )

      // Anonymous visitor consumes all 3 free trials
      expect((await guard.consumeTrial({ visitorId: 'v_1', request: req })).remaining).toBe(2)
      expect((await guard.consumeTrial({ visitorId: 'v_1', request: req })).remaining).toBe(1)
      expect((await guard.consumeTrial({ visitorId: 'v_1', request: req })).remaining).toBe(0)
      expect((await guard.consumeTrial({ visitorId: 'v_1', request: req })).allowed).toBe(false)

      // User signs up and claims anonymous session — inherits 3 consumed trials!
      const secret = 'test-cookie-secret-32-chars-minimum'
      const cookieVal = await signVisitorCookieValue('v_1', secret)
      const repo = new InMemoryAnonymousClaimRepository()
      repo.seedRecord('anon:v_1', 'rec_1')

      const claim = await guard.claimAnonymousToUser({
        cookieValue: cookieVal,
        cookieSecret: secret,
        repository: repo,
        welcomeCredits: 10,
        userId: 'u_alice',
        email: 'Alice.Smith+1@gmail.com',
        request: req,
      })
      expect(claim.claimed).toBe(true)
      expect(claim.inheritedConsumed).toBe(3)
      expect(claim.remainingTrials).toBe(0)
      expect(claim.canonicalEmail).toBe('alicesmith@gmail.com')
      // Welcome credits were NOT granted because anonymous visitor already consumed trials!
      expect(claim.authClaimResult?.welcomeCreditsGranted).toBe(0)
      expect(claim.authClaimResult?.transferredRecords).toBe(1)

      // Attacker clears cookies, changes IP/UA, and signs up with a Gmail dot + googlemail alias -> STILL blocked!
      const aliasCheck = await guard.checkTrialEligibility({
        userId: 'u_alice_alt',
        email: 'alicesmith+free2@googlemail.com',
      })
      expect(aliasCheck.allowed).toBe(false)
      expect(aliasCheck.consumed).toBe(3)
      expect(aliasCheck.remaining).toBe(0)
      expect(aliasCheck.matchedBy).toContain('canonical_email')
    })

    it('persists trial inheritance in SQL / D1 backend', async () => {
      d1Setup = await createMockD1()
      const adapter = createCloudflareD1Adapter(d1Setup.d1)
      expect(buildTrialAbuseSchemaStatements().length).toBe(1)

      const guard = createTrialAbuseGuard(adapter, { maxFreeTrials: 2 })
      await guard.init()

      await guard.consumeTrial({ visitorId: 'v_sql', amount: 2 })
      const claim = await guard.claimAnonymousToUser({
        visitorId: 'v_sql',
        userId: 'u_sql',
        email: 'bob+1@proton.me',
      })
      expect(claim.inheritedConsumed).toBe(2)
      expect(claim.remainingTrials).toBe(0)

      const check = await guard.checkTrialEligibility({ email: 'bob+99@proton.me' })
      expect(check.allowed).toBe(false)
      expect(check.consumed).toBe(2)
    })

    it('uses GREATEST(...) instead of 2-arg MAX(...) on PostgreSQL dialect', async () => {
      const executedSqls: string[] = []
      const pgAdapter = {
        dialect: 'postgres' as const,
        async query<T = Record<string, unknown>>() {
          return [] as T[]
        },
        async first<T = Record<string, unknown>>() {
          return null as T | null
        },
        async run(sql: string) {
          executedSqls.push(sql)
          return { changes: 1 }
        },
      }

      const guard = createTrialAbuseGuard(pgAdapter, { maxFreeTrials: 3 })
      await guard.consumeTrial({ visitorId: 'v_pg', amount: 1 })

      const upsertSql = executedSqls.find((s) => s.includes('ON CONFLICT(identity_key)'))
      expect(upsertSql).toBeTruthy()
      expect(upsertSql).toContain('GREATEST(aisaas_trial_usage.consumed, excluded.consumed)')
      expect(upsertSql).not.toMatch(/\bMAX\s*\(/i)
    })
  })

  describe('createAntiAbuseMiddleware', () => {
    it('combines DualBucketRateLimiter (trustForwardedHeaders: false default) + Turnstile + Disposable Email + TrialGuard', async () => {
      const kv = createMemoryKv()
      const trialGuard = createTrialAbuseGuard(kv, { maxFreeTrials: 2 })
      const rateLimiter = new DualBucketRateLimiter({
        windowMs: 60_000,
        maxAttempts: 3,
        maxDeliveries: 3,
      })

      const shield = createAntiAbuseMiddleware({
        feature: 'signup',
        rateLimiter,
        turnstile: {
          secretKey: 'ts_secret',
          expectedHostname: 'anglecue.app',
          fetchImpl: async (_url, init) => {
            const body = String(init?.body ?? '')
            const ok = body.includes('response=good_token')
            return new Response(
              JSON.stringify(
                ok
                  ? { success: true, hostname: 'anglecue.app' }
                  : { success: false, 'error-codes': ['invalid-input-response'] },
              ),
              { status: 200 },
            )
          },
        },
        blockDisposableEmail: {
          extraBlockedDomains: ['mytemp.test'],
        },
        trialGuard,
      })

      // 1. Bad Turnstile token -> 403
      const badTs = await shield.check(
        new Request('https://anglecue.app/api/signup', {
          method: 'POST',
          headers: {
            'cf-connecting-ip': '203.0.113.5',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ email: 'ok@gmail.com', 'cf-turnstile-response': 'bad' }),
        }),
      )
      expect(badTs.allowed).toBe(false)
      expect(badTs.status).toBe(403)
      expect(badTs.code).toBe('TURNSTILE_FAILED')

      // 2. Disposable email -> 400
      const disp = await shield.check(
        new Request('https://anglecue.app/api/signup', {
          method: 'POST',
          headers: {
            'cf-connecting-ip': '203.0.113.5',
            'content-type': 'application/json',
            'x-turnstile-token': 'good_token',
          },
          body: JSON.stringify({ email: 'bot@mytemp.test' }),
        }),
      )
      expect(disp.allowed).toBe(false)
      expect(disp.status).toBe(400)
      expect(disp.code).toBe('DISPOSABLE_EMAIL')

      // 3. Valid request passes via Hono middleware wrapper
      let nextCalled = false
      const store = new Map<string, unknown>()
      const mw = shield.middleware()
      const mwRes = await mw(
        {
          req: {
            raw: new Request('https://anglecue.app/api/signup', {
              method: 'POST',
              headers: {
                'cf-connecting-ip': '203.0.113.5',
                'content-type': 'application/json',
                'x-turnstile-token': 'good_token',
              },
              body: JSON.stringify({ email: 'Founder.One+test@gmail.com' }),
            }),
          },
          set: (k, v) => store.set(k, v),
        },
        async () => {
          nextCalled = true
        },
      )
      expect(mwRes).toBeUndefined()
      expect(nextCalled).toBe(true)
      expect(store.get('canonicalEmail')).toBe('founderone@gmail.com')

      // 4. 4th attempt from same IP hits DualBucketRateLimiter -> 429
      const rlRes = await shield.check(
        new Request('https://anglecue.app/api/signup', {
          method: 'POST',
          headers: {
            'cf-connecting-ip': '203.0.113.5',
            'x-turnstile-token': 'good_token',
          },
        }),
      )
      expect(rlRes.allowed).toBe(false)
      expect(rlRes.status).toBe(429)
      expect(rlRes.code).toBe('RATE_LIMITED')

      // 5. Verify trustForwardedHeaders defaults to false (spoofed XFF resolves to 0.0.0.0, not spoofed IP)
      const spoofedCheck = await shield.check(
        new Request('https://anglecue.app/api/signup', {
          method: 'POST',
          headers: {
            'x-forwarded-for': '8.8.8.8',
            'x-turnstile-token': 'good_token',
          },
        }),
      )
      expect(spoofedCheck.clientIp).toBe('0.0.0.0')
    })
  })
})
