import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { createNodeSqliteAdapter } from '../adapters.js'
import {
  buildApiKeysSchemaStatements,
  createApiKeyMeteredMiddleware,
  createApiKeyStore,
  type ApiKeyMeteredUsageEvent,
} from '../api-keys.js'
import { createCreditsLedger, InMemoryCreditsLedgerStore } from '../credits.js'

function createTestSqliteStore(nowFn?: () => number) {
  const sqlite = new DatabaseSync(':memory:')
  const adapter = createNodeSqliteAdapter(sqlite as any)
  const store = createApiKeyStore(adapter, { now: nowFn })
  return { sqlite, adapter, store }
}

describe('Customer API Keys & Metered Gateway (api-keys.ts)', () => {
  it('generates valid DDL across sqlite, postgres, and mysql dialects', () => {
    const pgStmts = buildApiKeysSchemaStatements('postgres')
    expect(pgStmts[0]).toContain('expires_at_ms BIGINT')
    expect(pgStmts[0]).toContain('key_hash TEXT NOT NULL UNIQUE')

    const mysqlStmts = buildApiKeysSchemaStatements('mysql')
    expect(mysqlStmts[0]).toContain('id VARCHAR(255) PRIMARY KEY')
    expect(mysqlStmts[0]).toContain('key_hash VARCHAR(64) NOT NULL UNIQUE')
  })

  it('creates keys returning plaintext once, stores only SHA-256 hash, and masks listKeys', async () => {
    let nowMs = 1_700_000_000_000
    const { sqlite, store } = createTestSqliteStore(() => nowMs)
    await store.init()

    const created = await store.createKey({
      accountId: 'acct_1',
      name: 'Production CLI',
      scopes: ['ai:generate', 'reports:read'],
      rateLimitRpm: 120,
      metadata: { tier: 'pro' },
    })

    expect(created.plaintextKey).toMatch(/^sk_live_[a-f0-9]{8}_[A-Za-z0-9_-]+$/)
    expect(created.key.keyPrefix).toMatch(/^sk_live_[a-f0-9]{8}$/)
    expect(created.key.maskedKey).toBe(`${created.key.keyPrefix}_****`)
    expect(created.key.scopes).toEqual(['ai:generate', 'reports:read'])
    expect(created.key.rateLimitRpm).toBe(120)

    // Raw DB row must NEVER contain plaintext key!
    const rawRow = sqlite
      .prepare('SELECT * FROM api_keys WHERE id = ?')
      .get(created.key.id) as Record<string, unknown>
    expect(JSON.stringify(rawRow)).not.toContain(created.plaintextKey)
    expect(String(rawRow.key_hash)).toMatch(/^[a-f0-9]{64}$/)

    // listKeys returns masked records only
    const listed = await store.listKeys('acct_1')
    expect(listed).toHaveLength(1)
    expect(listed[0].maskedKey).toBe(`${created.key.keyPrefix}_****`)
    expect((listed[0] as any).keyHash).toBeUndefined()
    expect((listed[0] as any).plaintextKey).toBeUndefined()

    // Verification succeeds and updates last_used_at_ms
    nowMs += 5_000
    const verified = await store.verifyKey(created.plaintextKey, {
      requiredScopes: ['ai:generate'],
    })
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.key.lastUsedAtMs).toBe(nowMs)
    }

    // Wrong secret sharing the exact same prefix fails constant-time hash comparison
    const tampered = `${created.key.keyPrefix}_AAAAAAAAAAAAAAAAAAAAAAAAAAAA`
    const tamperedRes = await store.verifyKey(tampered)
    expect(tamperedRes).toEqual({ ok: false, reason: 'invalid_key' })

    // Missing scope fails with insufficient_scope
    const badScope = await store.verifyKey(created.plaintextKey, {
      requiredScopes: ['billing:write'],
    })
    expect(badScope.ok).toBe(false)
    if (!badScope.ok) {
      expect(badScope.reason).toBe('insufficient_scope')
      expect(badScope.missingScopes).toEqual(['billing:write'])
    }
  })

  it('enforces expiry, revocation, cross-tenant revoke guard, wildcard scopes, and key rotation', async () => {
    let nowMs = 1_700_000_000_000
    const { store } = createTestSqliteStore(() => nowMs)
    await store.init()

    // 1. Expiration
    const expiring = await store.createKey({
      accountId: 'acct_exp',
      scopes: ['ai:*'],
      expiresAtMs: nowMs + 10_000,
    })
    // Namespace wildcard ai:* matches ai:generate
    const okBefore = await store.verifyKey(expiring.plaintextKey, {
      requiredScopes: ['ai:generate'],
    })
    expect(okBefore.ok).toBe(true)

    nowMs += 10_000
    const expiredRes = await store.verifyKey(expiring.plaintextKey)
    expect(expiredRes.ok).toBe(false)
    if (!expiredRes.ok) expect(expiredRes.reason).toBe('expired')

    // 2. Revocation & accountId isolation
    const active = await store.createKey({
      accountId: 'acct_a',
      scopes: ['*'],
      rateLimitRpm: 30,
    })
    expect(await store.revokeKey(active.key.id, { accountId: 'acct_other' })).toBe(false)
    expect(await store.revokeKey(active.key.id, { accountId: 'acct_a' })).toBe(true)
    const revokedRes = await store.verifyKey(active.plaintextKey)
    expect(revokedRes.ok).toBe(false)
    if (!revokedRes.ok) expect(revokedRes.reason).toBe('revoked')

    // listKeys hides revoked by default
    expect(await store.listKeys('acct_a')).toHaveLength(0)
    expect(await store.listKeys('acct_a', { includeRevoked: true })).toHaveLength(1)

    // 3. Rotation with grace period & immediate rotation
    const orig = await store.createKey({
      accountId: 'acct_rot',
      name: 'Primary',
      scopes: ['embed:read'],
      rateLimitRpm: 45,
    })
    const rotatedGrace = await store.rotateKey(orig.key.id, {
      accountId: 'acct_rot',
      gracePeriodMs: 60_000,
    })
    expect(rotatedGrace.previousKeyId).toBe(orig.key.id)
    expect(rotatedGrace.key.scopes).toEqual(['embed:read'])
    expect(rotatedGrace.key.rateLimitRpm).toBe(45)

    // Both old and new work during grace period
    expect((await store.verifyKey(orig.plaintextKey)).ok).toBe(true)
    expect((await store.verifyKey(rotatedGrace.plaintextKey)).ok).toBe(true)

    // After grace period, old expires while new remains active
    nowMs += 60_001
    const oldAfterGrace = await store.verifyKey(orig.plaintextKey)
    expect(oldAfterGrace.ok).toBe(false)
    if (!oldAfterGrace.ok) expect(oldAfterGrace.reason).toBe('expired')
    expect((await store.verifyKey(rotatedGrace.plaintextKey)).ok).toBe(true)

    // Immediate rotation revokes previous key right away
    const rotatedImmediate = await store.rotateKey(rotatedGrace.key.id, { accountId: 'acct_rot' })
    const prevImmediate = await store.verifyKey(rotatedGrace.plaintextKey)
    expect(prevImmediate.ok).toBe(false)
    if (!prevImmediate.ok) expect(prevImmediate.reason).toBe('revoked')
    expect((await store.verifyKey(rotatedImmediate.plaintextKey)).ok).toBe(true)
  })

  it('meters credits atomically, enforces DualBucketRateLimiter, emits channel=api, and refunds on failure or 5xx', async () => {
    let nowMs = 1_700_000_000_000
    const { store } = createTestSqliteStore(() => nowMs)
    await store.init()

    const ledger = createCreditsLedger(new InMemoryCreditsLedgerStore(), { now: () => nowMs })
    await ledger.grant({
      grantId: 'g_topup_1',
      accountId: 'acct_api',
      source: 'topup',
      amount: 10,
      nowMs,
    })

    const { plaintextKey, key } = await store.createKey({
      accountId: 'acct_api',
      scopes: ['ai:run'],
      rateLimitRpm: 10,
    })

    const usageEvents: ApiKeyMeteredUsageEvent[] = []
    const metered = createApiKeyMeteredMiddleware({
      store,
      ledger,
      feature: 'ai.run',
      requiredScopes: ['ai:run'],
      creditCost: 3,
      now: () => nowMs,
      onUsage: (evt) => {
        usageEvents.push(evt)
      },
    })

    const makeReq = (authHeader?: string, opId?: string) =>
      new Request('https://api.example.com/v1/run', {
        method: 'POST',
        headers: {
          ...(authHeader ? { authorization: authHeader } : {}),
          ...(opId ? { 'idempotency-key': opId } : {}),
        },
      })

    // 1. Missing key -> 401
    const unauth = await metered(makeReq(), async () => new Response('ok'))
    expect(unauth.status).toBe(401)

    // 2. Valid request deducts 3 credits and emits headers + channel='api'
    const okRes = await metered(makeReq(`Bearer ${plaintextKey}`, 'op-1'), async (ctx) => {
      expect(ctx.channel).toBe('api')
      expect(ctx.apiKey.id).toBe(key.id)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('X-RateLimit-Limit')).toBe('10')
    expect(okRes.headers.get('X-RateLimit-Remaining')).toBe('9')
    expect(okRes.headers.get('X-Credits-Remaining')).toBe('7')
    expect(usageEvents[0]).toMatchObject({
      channel: 'api',
      accountId: 'acct_api',
      keyId: key.id,
      reservedCredits: 3,
      settledCredits: 3,
      refundedCredits: 0,
      creditsRemaining: 7,
      ok: true,
    })

    // 3. Downstream throws -> credits are 100% refunded!
    await expect(
      metered(makeReq(`Bearer ${plaintextKey}`, 'op-throw'), async () => {
        throw new Error('upstream_llm_timeout')
      }),
    ).rejects.toThrow('upstream_llm_timeout')
    expect((await ledger.getBalance('acct_api', nowMs)).available).toBe(7)
    expect(usageEvents[1]).toMatchObject({
      channel: 'api',
      reservedCredits: 3,
      settledCredits: 0,
      refundedCredits: 3,
      creditsRemaining: 7,
      ok: false,
    })

    // 4. Downstream returns HTTP 503 -> credits are 100% refunded!
    const res503 = await metered(makeReq(`Bearer ${plaintextKey}`, 'op-503'), async () => {
      return new Response('upstream unavailable', { status: 503 })
    })
    expect(res503.status).toBe(503)
    expect(res503.headers.get('X-Credits-Remaining')).toBe('7')
    expect((await ledger.getBalance('acct_api', nowMs)).available).toBe(7)

    // 5. Concurrent requests racing against remaining 7 credits (cost 3 each -> max 2 succeed, rest 402!)
    const concurrentResults = await Promise.all([
      metered(makeReq(`Bearer ${plaintextKey}`, 'op-c1'), async () => new Response('c1', { status: 200 })),
      metered(makeReq(`Bearer ${plaintextKey}`, 'op-c2'), async () => new Response('c2', { status: 200 })),
      metered(makeReq(`Bearer ${plaintextKey}`, 'op-c3'), async () => new Response('c3', { status: 200 })),
      metered(makeReq(`Bearer ${plaintextKey}`, 'op-c4'), async () => new Response('c4', { status: 200 })),
    ])
    const statuses = concurrentResults.map((r) => r.status).sort()
    expect(statuses).toEqual([200, 200, 402, 402])
    expect((await ledger.getBalance('acct_api', nowMs)).available).toBe(1)

    // 6. Per-key RPM rate limit enforcement -> 429 with Retry-After and 0 credits deducted
    const tightKey = await store.createKey({
      accountId: 'acct_api',
      scopes: ['ai:run'],
      rateLimitRpm: 2,
    })
    await ledger.grant({
      grantId: 'g_topup_2',
      accountId: 'acct_api',
      source: 'topup',
      amount: 20,
      nowMs,
    })
    const r1 = await metered(makeReq(`Bearer ${tightKey.plaintextKey}`, 'op-r1'), async () => new Response('1'))
    const r2 = await metered(makeReq(`Bearer ${tightKey.plaintextKey}`, 'op-r2'), async () => new Response('2'))
    const r3 = await metered(makeReq(`Bearer ${tightKey.plaintextKey}`, 'op-r3'), async () => new Response('3'))
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(r3.status).toBe(429)
    expect(r3.headers.get('X-RateLimit-Limit')).toBe('2')
    expect(r3.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(r3.headers.get('Retry-After')).toBe('60')
    // Balance only deducted twice (21 - 6 = 15), NOT on the 429 call
    expect((await ledger.getBalance('acct_api', nowMs)).available).toBe(15)
  })
})
