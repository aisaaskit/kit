import { describe, expect, it } from 'vitest'
import { AisaasError } from '@aisaaskit/core'
import {
  createCloudflareD1Adapter,
  createMysqlAdapter,
  createNodeSqliteAdapter,
  createPostgresAdapter,
  createSqlQuotaLedgerStore,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type MysqlPoolLike,
  type PostgresPoolLike,
} from '../adapters.js'
import { Actor } from '../auth.js'
import {
  DEFAULT_DUAL_BUCKET_MAX_ENTRIES,
  DualBucketRateLimiter,
  EntitlementEngine,
  defineEntitlements,
} from '../entitlements.js'
import {
  DailyCostCircuitBreaker,
  InMemoryAtomicQuotaStore,
  QuotaLedger,
  SqlExecutor,
  SqlQuotaLedgerStore,
} from '../usage.js'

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

async function createNodeSqliteExecutor(): Promise<{ exec: SqlExecutor; close: () => void }> {
  const modName = 'node:sqlite'
  const mod = (await import(modName)) as {
    DatabaseSync: new (path: string) => NodeSqliteDatabase
  }
  const db = new mod.DatabaseSync(':memory:')
  const exec: SqlExecutor = {
    exec(sql) {
      db.exec(sql)
    },
    run(sql, params = []) {
      const res = db.prepare(sql).run(...params)
      return { changes: Number(res.changes) }
    },
    get<T>(sql: string, params: readonly unknown[] = []) {
      return db.prepare(sql).get(...params) as T | undefined
    },
    all<T>(sql: string, params: readonly unknown[] = []) {
      return db.prepare(sql).all(...params) as T[]
    },
  }
  return { exec, close: () => db.close() }
}

describe('@aisaaskit/kit/usage & entitlements: concurrent quota, 3-phase ledger, dual-bucket, daily cost cap', () => {
  it('prevents concurrent quota oversell (50 parallel requests vs limit 10) on in-memory atomic store', async () => {
    const ledger = new QuotaLedger(new InMemoryAtomicQuotaStore())
    await ledger.setLimit('user:u1', 'storeScan', 10)

    const attempts = Array.from({ length: 50 }, (_, idx) =>
      ledger
        .reserve({
          operationId: `op-mem-${idx}`,
          actorKey: 'user:u1',
          feature: 'storeScan',
          amount: 1,
        })
        .then(() => 'ok' as const)
        .catch((err) => (err instanceof AisaasError ? err.code : 'other')),
    )

    const outcomes = await Promise.all(attempts)
    expect(outcomes.filter((r) => r === 'ok')).toHaveLength(10)
    expect(outcomes.filter((r) => r === 'QUOTA_EXCEEDED')).toHaveLength(40)

    const bal = await ledger.getBalance('user:u1', 'storeScan')
    expect(bal).toEqual({ actorKey: 'user:u1', feature: 'storeScan', limit: 10, used: 0, reserved: 10 })
  })

  it('prevents concurrent quota oversell via REAL SQL conditional updates (node:sqlite) and runs 3-phase lifecycle', async () => {
    const { exec, close } = await createNodeSqliteExecutor()
    try {
      const sqlStore = new SqlQuotaLedgerStore(exec)
      await sqlStore.init()
      const ledger = new QuotaLedger(sqlStore)
      await ledger.setLimit('user:sql1', 'storeScan', 10)

      // 50 concurrent reservations against limit 10 -> strictly 10 succeed
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          ledger
            .reserve({
              operationId: `op-sql-${i}`,
              actorKey: 'user:sql1',
              feature: 'storeScan',
              amount: 1,
              nowMs: 1_000,
              ttlMs: 5_000,
            })
            .then(() => 'ok' as const)
            .catch((err) => (err instanceof AisaasError ? err.code : 'other')),
        ),
      )

      expect(results.filter((r) => r === 'ok')).toHaveLength(10)
      expect(results.filter((r) => r === 'QUOTA_EXCEEDED')).toHaveLength(40)

      // Settle op-sql-0 twice -> idempotent, only moves 1 unit from reserved -> used
      await ledger.settle('op-sql-0')
      await ledger.settle('op-sql-0')
      // Release op-sql-1 -> frees 1 unit
      await ledger.release('op-sql-1', 'upstream_error')
      // Pending reconcile op-sql-2 -> keeps reservation held until reconciled
      const pending = await ledger.markPendingReconcile('op-sql-2', 'upstream_timeout')
      expect(pending.status).toBe('pending_reconcile')

      let bal = await ledger.getBalance('user:sql1', 'storeScan')
      expect(bal).toEqual({
        actorKey: 'user:sql1',
        feature: 'storeScan',
        limit: 10,
        used: 1,
        reserved: 8,
      })

      // Reclaim orphaned reservations past TTL (leaves pending_reconcile untouched)
      const reclaimed = await ledger.reclaimOrphaned(10_000)
      expect(reclaimed).toHaveLength(7)

      bal = await ledger.getBalance('user:sql1', 'storeScan')
      expect(bal).toEqual({
        actorKey: 'user:sql1',
        feature: 'storeScan',
        limit: 10,
        used: 1,
        reserved: 1, // only op-sql-2 (pending_reconcile) remains held
      })

      // Final reconciliation settles op-sql-2
      await ledger.settle('op-sql-2')
      bal = await ledger.getBalance('user:sql1', 'storeScan')
      expect(bal).toEqual({
        actorKey: 'user:sql1',
        feature: 'storeScan',
        limit: 10,
        used: 2,
        reserved: 0,
      })
    } finally {
      close()
    }
  })

  it('enforces attempt vs delivery dual-bucket rate limiter (failed calls count attempt, deliveries dedup by resource)', async () => {
    const limiter = new DualBucketRateLimiter({
      windowMs: 60_000,
      maxAttempts: 4,
      maxDeliveries: 2,
      now: () => 1_000_000,
    })

    const plans = defineEntitlements({
      free: { storeScan: { enabled: true, quota: 5 } },
    })
    const ledger = new QuotaLedger(new InMemoryAtomicQuotaStore())
    const engine = new EntitlementEngine(plans, ledger, limiter)
    const anonActor: Actor = {
      kind: 'anonymous',
      key: 'anon:v1',
      visitorId: 'v1',
      ipPrefix: '2001:0db8::/64',
      plan: 'free',
      cookieVerified: true,
    }

    // 1. Failed call counts against attempt bucket, releases quota, does NOT count delivery
    const lease1 = await engine.require({
      actor: anonActor,
      feature: 'storeScan',
      operationId: 'op-1',
      reserve: 1,
      bucket: 'attempt_and_delivery',
      resourceKey: 'https://shop-a.com',
    })
    await lease1.release('upstream_500')

    // 2. Successful delivery for shop-a.com counts 1 delivery + 1 attempt
    const lease2 = await engine.require({
      actor: anonActor,
      feature: 'storeScan',
      operationId: 'op-2',
      reserve: 1,
      bucket: 'attempt_and_delivery',
      resourceKey: 'https://shop-a.com',
    })
    await lease2.settle()
    expect(lease2.deduplicatedDelivery).toBe(false)

    // 3. Re-scanning SAME resource shop-a.com deduplicates delivery & releases quota!
    const lease3 = await engine.require({
      actor: anonActor,
      feature: 'storeScan',
      operationId: 'op-3',
      reserve: 1,
      bucket: 'attempt_and_delivery',
      resourceKey: 'https://shop-a.com',
    })
    await lease3.settle()
    expect(lease3.deduplicatedDelivery).toBe(true)

    const bal = await ledger.getBalance('anon:v1', 'storeScan')
    expect(bal?.used).toBe(1) // deduplicated resource only charged once

    // 4. Fourth attempt succeeds (shop-b.com)
    const lease4 = await engine.require({
      actor: anonActor,
      feature: 'storeScan',
      operationId: 'op-4',
      reserve: 1,
      bucket: 'attempt_and_delivery',
      resourceKey: 'https://shop-b.com',
    })
    await lease4.settle()

    // 5. Fifth call hits attempt limit (4) even though quota limit was 5
    await expect(
      engine.require({
        actor: anonActor,
        feature: 'storeScan',
        operationId: 'op-5',
        reserve: 1,
        bucket: 'attempt_and_delivery',
        resourceKey: 'https://shop-c.com',
      }),
    ).rejects.toThrow(/Attempt rate limit exceeded/)
  })

  it('enforces global daily cost circuit breaker and deduplicates vendor cost per attempt_id', () => {
    const fixedDate = new Date('2026-12-19T12:00:00Z')
    const breaker = new DailyCostCircuitBreaker({
      globalDailyCostCapUsd: 1.0,
      now: () => fixedDate,
    })

    const baseRecord = {
      project_id: 'dtc-shield',
      env: 'production' as const,
      operation_id: 'op-cost-1',
      actor_key: 'user:u1',
      feature: 'storeScan',
      provider: 'openai',
      model: 'gpt-4o-mini',
      tokens_in: 1000,
      tokens_out: 500,
      cost_usd: 0.45,
      latency_ms: 420,
      schema_ok: true,
      guardrail_passed: true,
      occurred_at: '2026-12-19T12:00:00Z',
    }

    // Attempt 1 recorded
    const r1 = breaker.recordCost({ ...baseRecord, attempt_id: 'att-1' })
    expect(r1.inserted).toBe(true)
    // Duplicate attempt_id ignored
    const r1Dup = breaker.recordCost({ ...baseRecord, attempt_id: 'att-1' })
    expect(r1Dup.inserted).toBe(false)
    // Retry attempt 2 recorded separately (vendor cost preserved across retries)
    const r2 = breaker.recordCost({ ...baseRecord, attempt_id: 'att-2', cost_usd: 0.6 })
    expect(r2.inserted).toBe(true)
    expect(breaker.getDailySpendUsd()).toBeCloseTo(1.05, 5)
    expect(breaker.getRecords()).toHaveLength(2)

    // Next call trips globalDailyCostCapUsd
    expect(() => breaker.checkAllowed(0.01)).toThrow(/Global daily cost cap/)
  })

  it('runs SqlQuotaLedgerStore natively with createCloudflareD1Adapter (mock D1 without glue code)', async () => {
    const modName = 'node:sqlite'
    const mod = (await import(modName)) as {
      DatabaseSync: new (path: string) => NodeSqliteDatabase
    }
    const db = new mod.DatabaseSync(':memory:')

    try {
      // Minimal D1 mock implementing only prepare() (no exec() required)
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
      const d1: D1DatabaseLike = {
        prepare: (query: string) => makeStmt(query),
      }

      const d1Adapter = createCloudflareD1Adapter(d1)
      const store = new SqlQuotaLedgerStore(d1Adapter)
      await store.init()

      const ledger = new QuotaLedger(store)
      await ledger.setLimit('user:d1', 'returnAnalysis', 8)
      // Updating limit via ON CONFLICT upsert works cleanly
      await ledger.setLimit('user:d1', 'returnAnalysis', 6)

      // 25 parallel reservations against limit 6 -> strictly 6 succeed
      const outcomes = await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          ledger
            .reserve({
              operationId: `op-d1-${i}`,
              actorKey: 'user:d1',
              feature: 'returnAnalysis',
              amount: 1,
              nowMs: 10_000,
              ttlMs: 5_000,
            })
            .then(() => 'ok' as const)
            .catch((err) => (err instanceof AisaasError ? err.code : 'other')),
        ),
      )

      expect(outcomes.filter((r) => r === 'ok')).toHaveLength(6)
      expect(outcomes.filter((r) => r === 'QUOTA_EXCEEDED')).toHaveLength(19)

      // Settle op-d1-0 (idempotent), release op-d1-1, hold op-d1-2 pending_reconcile
      await ledger.settle('op-d1-0')
      await ledger.settle('op-d1-0')
      await ledger.release('op-d1-1', 'cancelled')
      await ledger.markPendingReconcile('op-d1-2', 'vendor_timeout')

      // Reclaim remaining 3 expired reservations
      const reclaimed = await ledger.reclaimOrphaned(20_000)
      expect(reclaimed).toHaveLength(3)

      const bal = await ledger.getBalance('user:d1', 'returnAnalysis')
      expect(bal).toEqual({
        actorKey: 'user:d1',
        feature: 'returnAnalysis',
        limit: 6,
        used: 1,
        reserved: 1,
      })

      const res2 = await ledger.getReservation('op-d1-2')
      expect(res2).toMatchObject({
        operationId: 'op-d1-2',
        status: 'pending_reconcile',
        reason: 'vendor_timeout',
        createdAtMs: 10_000,
        expiresAtMs: 15_000,
      })
    } finally {
      db.close()
    }
  })

  it('runs SqlQuotaLedgerStore / createSqlQuotaLedgerStore natively with createNodeSqliteAdapter, Postgres, and MySQL adapters', async () => {
    const modName = 'node:sqlite'
    const mod = (await import(modName)) as {
      DatabaseSync: new (path: string) => NodeSqliteDatabase
    }
    const db = new mod.DatabaseSync(':memory:')

    try {
      const sqliteAdapter = createNodeSqliteAdapter(db)
      const store = createSqlQuotaLedgerStore(sqliteAdapter)
      await store.init()

      const ledger = new QuotaLedger(store)
      await ledger.setLimit('user:node', 'aiDraft', 3)

      const r1 = await ledger.reserve({
        operationId: 'op-node-1',
        actorKey: 'user:node',
        feature: 'aiDraft',
        amount: 2,
        nowMs: 50_000,
        ttlMs: 10_000,
      })
      expect(r1.status).toBe('reserved')

      // Idempotent duplicate operationId returns same reservation without double-reserving
      const r1Dup = await ledger.reserve({
        operationId: 'op-node-1',
        actorKey: 'user:node',
        feature: 'aiDraft',
        amount: 2,
        nowMs: 50_000,
        ttlMs: 10_000,
      })
      expect(r1Dup).toEqual(r1)

      // Exceeding remaining quota (1 left, requesting 2) throws QUOTA_EXCEEDED
      await expect(
        ledger.reserve({
          operationId: 'op-node-2',
          actorKey: 'user:node',
          feature: 'aiDraft',
          amount: 2,
          nowMs: 50_000,
          ttlMs: 10_000,
        }),
      ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })

      await ledger.settle('op-node-1')
      expect(await ledger.getBalance('user:node', 'aiDraft')).toEqual({
        actorKey: 'user:node',
        feature: 'aiDraft',
        limit: 3,
        used: 2,
        reserved: 0,
      })
    } finally {
      db.close()
    }

    // Verify Postgres adapter generates BIGINT DDL, $1/$2 params, and coerces BIGINT strings
    const pgCalls: Array<{ text: string; values?: readonly unknown[] }> = []
    const pgPool: PostgresPoolLike = {
      async query<T = Record<string, unknown>>(text: string, values?: readonly unknown[]) {
        pgCalls.push({ text, values })
        if (text.includes('FROM quota_balances')) {
          return {
            rows: [
              {
                actor_key: 'user:pg',
                feature: 'scan',
                limit_amount: '10',
                used_amount: '3',
                reserved_amount: '2',
              } as unknown as T,
            ],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 1 }
      },
    }
    const pgStore = createSqlQuotaLedgerStore(createPostgresAdapter(pgPool))
    await pgStore.init()
    await pgStore.setLimit('user:pg', 'scan', 10)
    const pgBal = await pgStore.getBalance('user:pg', 'scan')
    expect(pgCalls[1].text).toContain('created_at_ms BIGINT NOT NULL')
    expect(pgCalls[2].text).toContain('VALUES ($1, $2, $3, 0, 0)')
    expect(pgBal).toEqual({ actorKey: 'user:pg', feature: 'scan', limit: 10, used: 3, reserved: 2 })

    // Verify MySQL adapter generates VARCHAR(255) PKs and ON DUPLICATE KEY UPDATE
    const mysqlCalls: string[] = []
    const mysqlPool: MysqlPoolLike = {
      async execute(sql) {
        mysqlCalls.push(sql)
        return [{ affectedRows: 1 }, undefined]
      },
    }
    const mysqlStore = new SqlQuotaLedgerStore(createMysqlAdapter(mysqlPool))
    await mysqlStore.init()
    await mysqlStore.setLimit('user:my', 'scan', 10)
    expect(mysqlCalls[0]).toContain('actor_key VARCHAR(255) NOT NULL')
    expect(mysqlCalls[1]).toContain('operation_id VARCHAR(255) PRIMARY KEY')
    expect(mysqlCalls[1]).toContain('created_at_ms BIGINT NOT NULL')
    expect(mysqlCalls[2]).toContain('AS new_row')
    expect(mysqlCalls[2]).toContain('ON DUPLICATE KEY UPDATE')
    expect(mysqlCalls[2]).not.toContain('ON CONFLICT')
  })

  it('prunes expired DualBucketRateLimiter entries and strictly enforces maxEntries under high cardinality', () => {
    expect(DEFAULT_DUAL_BUCKET_MAX_ENTRIES).toBe(10_000)

    // 1. Validates maxEntries
    expect(
      () => new DualBucketRateLimiter({ windowMs: 60_000, maxAttempts: 5, maxDeliveries: 5, maxEntries: 0 }),
    ).toThrow(AisaasError)
    expect(
      () => new DualBucketRateLimiter({ windowMs: 60_000, maxAttempts: 5, maxDeliveries: 5, maxEntries: -10 }),
    ).toThrow(AisaasError)
    expect(
      () => new DualBucketRateLimiter({ windowMs: 60_000, maxAttempts: 5, maxDeliveries: 5, maxEntries: 1.5 }),
    ).toThrow(AisaasError)

    // 2. Explicit prune() evicts expired entries and keeps active entries intact
    let nowMs = 1_000_000
    const limiter = new DualBucketRateLimiter({
      windowMs: 60_000,
      maxAttempts: 5,
      maxDeliveries: 3,
      now: () => nowMs,
      maxEntries: 50,
    })

    // Read-only checks for unseen keys do not allocate map entries
    expect(limiter.checkDeliveryAllowed('anon:never-seen', 'scan')).toBe(true)
    expect(limiter.getSnapshot('anon:never-seen', 'scan').attempts).toBe(0)
    expect(limiter.size).toBe(0)

    for (let i = 0; i < 10; i++) {
      limiter.recordAttempt(`old-${i}`, 'scan')
    }
    expect(limiter.size).toBe(10)

    nowMs += 30_000
    for (let i = 0; i < 5; i++) {
      limiter.recordAttempt(`fresh-${i}`, 'scan')
      limiter.recordDelivery(`fresh-${i}`, 'scan', `res-${i}`)
    }
    expect(limiter.size).toBe(15)

    // Advance 35s more: old-* are 65s old (expired), fresh-* are 35s old (active)
    nowMs += 35_000
    const evicted = limiter.prune()
    expect(evicted).toBe(10)
    expect(limiter.size).toBe(5)
    expect(limiter.getSnapshot('fresh-0', 'scan')).toEqual({
      attempts: 1,
      deliveries: 1,
      remainingAttempts: 4,
      remainingDeliveries: 2,
    })

    // 3. Automatic periodic pruning clears expired entries once windowMs elapses
    nowMs += 60_000
    limiter.recordAttempt('post-window', 'scan')
    expect(limiter.size).toBe(1)

    // 4. High-cardinality flood strictly respects maxEntries cap
    const capped = new DualBucketRateLimiter({
      windowMs: 60_000,
      maxAttempts: 5,
      maxDeliveries: 5,
      now: () => nowMs,
      maxEntries: 25,
    })
    for (let i = 0; i < 500; i++) {
      capped.recordAttempt(`flood-ip-${i}`, 'scan')
      expect(capped.size).toBeLessThanOrEqual(25)
    }
    expect(capped.size).toBe(25)

    // 5. At capacity, expired head entries are evicted before any active entries
    let rollingMs = 10_000
    const rolling = new DualBucketRateLimiter({
      windowMs: 60_000,
      maxAttempts: 5,
      maxDeliveries: 5,
      now: () => rollingMs,
      maxEntries: 4,
    })
    rolling.recordAttempt('u1', 'scan')
    rolling.recordAttempt('u2', 'scan')
    rollingMs = 50_000
    rolling.recordAttempt('u3', 'scan')
    rolling.recordAttempt('u3', 'scan')
    rolling.recordAttempt('u4', 'scan')
    expect(rolling.size).toBe(4)
    // Reset periodic prune timestamp at 50_000 so the capacity check at 75_000 exercises evictToCapacity directly
    expect(rolling.prune()).toBe(0)

    // At 75_000: u1 & u2 are expired (65s >= 60s), while u3 & u4 are still active (25s < 60s)
    rollingMs = 75_000
    rolling.recordAttempt('u5', 'scan')
    rolling.recordAttempt('u6', 'scan')
    expect(rolling.size).toBe(4)
    expect(rolling.getSnapshot('u3', 'scan').attempts).toBe(2)
    expect(rolling.getSnapshot('u4', 'scan').attempts).toBe(1)
    expect(rolling.getSnapshot('u5', 'scan').attempts).toBe(1)
    expect(rolling.getSnapshot('u6', 'scan').attempts).toBe(1)
  })
})
