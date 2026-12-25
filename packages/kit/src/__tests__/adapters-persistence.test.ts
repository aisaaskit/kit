import { describe, expect, it } from 'vitest'
import { AisaasError } from '@aisaaskit/core'
import {
  KIT_STATE_SCHEMA_SQL,
  convertQuestionMarksToPostgresParams,
  createCloudflareD1Adapter,
  createCloudflareKvStore,
  createKvRateLimitStore,
  createPostgresAdapter,
  createRedisKvStore,
  createSqlIdempotencyStore,
  createSqlResumableJobStore,
  createSqlWebhookStore,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type KvNamespaceLike,
  type PostgresPoolLike,
  type RedisLike,
} from '../adapters.js'
import { BillingWebhookProcessor } from '../billing.js'
import { IdempotencyStore } from '../db.js'
import { DualBucketRateLimiter, EntitlementEngine, defineEntitlements } from '../entitlements.js'
import { ResumableJobRunner } from '../jobs.js'
import { InMemoryAtomicQuotaStore, QuotaLedger } from '../usage.js'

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

async function createMockD1OverSqlite(): Promise<{
  d1: D1DatabaseLike
  db: NodeSqliteDatabase
  close: () => void
}> {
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
      const results = db.prepare(query).all(...bound) as T[]
      return { results }
    },
    async first<T = Record<string, unknown>>() {
      const row = db.prepare(query).get(...bound) as T | undefined
      return row ?? null
    },
    async run() {
      const res = db.prepare(query).run(...bound)
      return { success: true, meta: { changes: Number(res.changes) } }
    },
  })

  const d1: D1DatabaseLike = {
    prepare: (query: string) => makeStmt(query),
    async exec(query: string) {
      db.exec(query)
    },
  }

  return { d1, db, close: () => db.close() }
}

function createInMemoryKvNamespace(): KvNamespaceLike & {
  lastTtl: Record<string, number | undefined>
} {
  const map = new Map<string, string>()
  const lastTtl: Record<string, number | undefined> = {}
  return {
    lastTtl,
    async get(key) {
      return map.get(key) ?? null
    },
    async put(key, value, options) {
      map.set(key, value)
      lastTtl[key] = options?.expirationTtl
    },
    async delete(key) {
      map.delete(key)
    },
  }
}

describe('@aisaaskit/kit/adapters — SQL & KV persistent storage', () => {
  it('converts ? placeholders to PostgreSQL $1, $2 safely outside string literals, identifiers, and comments', () => {
    const sql = `
      SELECT id, 'is this a question? it''s ?' AS label, "col?name"
      FROM items -- trailing comment with ?
      /* block comment with ? and ?? */
      WHERE tenant_id = ? AND status = ? AND note <> '?'
      LIMIT ?
    `
    const converted = convertQuestionMarksToPostgresParams(sql)
    expect(converted).toContain("'is this a question? it''s ?'")
    expect(converted).toContain('"col?name"')
    expect(converted).toContain('-- trailing comment with ?')
    expect(converted).toContain('/* block comment with ? and ?? */')
    expect(converted).toContain("WHERE tenant_id = $1 AND status = $2 AND note <> '?'")
    expect(converted).toContain('LIMIT $3')
  })

  it('adapts PostgresPoolLike with automatic $1/$2 rewriting across query/first/run', async () => {
    const calls: Array<{ text: string; values?: readonly unknown[] }> = []
    const pool: PostgresPoolLike = {
      async query<T = Record<string, unknown>>(text: string, values?: readonly unknown[]) {
        calls.push({ text, values })
        if (text.startsWith('SELECT')) {
          return { rows: [{ id: 'row_1', name: 'alpha' } as unknown as T], rowCount: 1 }
        }
        return { rows: [], rowCount: 2 }
      },
    }

    const pg = createPostgresAdapter(pool)
    const rows = await pg.query<{ id: string }>(
      "SELECT id FROM demo WHERE label <> '?' AND a = ? AND b = ?",
      ['x', 42],
    )
    expect(rows).toEqual([{ id: 'row_1', name: 'alpha' }])
    expect(calls[0].text).toBe("SELECT id FROM demo WHERE label <> '?' AND a = $1 AND b = $2")
    expect(calls[0].values).toEqual(['x', 42])

    const single = await pg.first<{ id: string }>('SELECT id FROM demo WHERE id = ?', ['row_1'])
    expect(single?.id).toBe('row_1')

    const runRes = await pg.run('UPDATE demo SET active = ? WHERE id = ?', [true, 'row_1'])
    expect(runRes.changes).toBe(2)
    expect(calls[2].text).toBe('UPDATE demo SET active = $1 WHERE id = $2')
  })

  it('persists IdempotencyStore, BillingWebhookProcessor, and ResumableJobRunner across instances on D1/SQLite', async () => {
    const { d1, db, close } = await createMockD1OverSqlite()
    try {
      // Verify KIT_STATE_SCHEMA_SQL is valid & idempotent
      db.exec(KIT_STATE_SCHEMA_SQL)
      db.exec(KIT_STATE_SCHEMA_SQL)

      const sql = createCloudflareD1Adapter(d1)

      // 1. SQL IdempotencyStore across two separate instances
      const idemBacking = createSqlIdempotencyStore(sql)
      const idemA = new IdempotencyStore(idemBacking)
      const idemB = new IdempotencyStore(idemBacking)

      let executions = 0
      const first = await idemA.execute('checkout', 'key-1', { plan: 'pro', qty: 1 }, async () => {
        executions++
        return { orderId: 'ord_100', total: 2900 }
      })
      expect(first.replayed).toBe(false)
      expect(first.result).toEqual({ orderId: 'ord_100', total: 2900 })

      // Different instance replays from SQL without re-running fn
      const replay = await idemB.execute('checkout', 'key-1', { qty: 1, plan: 'pro' }, async () => {
        executions++
        return { orderId: 'should_not_run', total: 0 }
      })
      expect(replay.replayed).toBe(true)
      expect(replay.result).toEqual({ orderId: 'ord_100', total: 2900 })
      expect(executions).toBe(1)

      // Different payload on same key throws IDEMPOTENCY_CONFLICT
      await expect(
        idemB.execute('checkout', 'key-1', { plan: 'enterprise', qty: 1 }, async () => ({ ok: true })),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })

      // 2. SQL BillingWebhookProcessor across two separate instances
      const whBacking = createSqlWebhookStore(sql)
      const procA = new BillingWebhookProcessor(whBacking)
      const procB = new BillingWebhookProcessor(whBacking)

      const applied = await procA.processEvent(
        {
          project_id: 'proj',
          env: 'production',
          provider: 'stripe',
          event_id: 'evt_200',
          event_type: 'customer.subscription.deleted',
          entity_id: 'sub_persist_1',
          occurred_at: '2026-12-20T10:10:00Z',
          order_id: 'ord_200',
          benefit_key: 'pro_credits',
          period_key: '2026-12',
          payload: { status: 'canceled' },
        },
        () => ({ status: 'canceled' }),
      )
      expect(applied.status).toBe('applied')
      expect(applied.benefitGranted).toBe(true)

      // Fresh processor instance detects duplicate event_id
      const dup = await procB.processEvent(
        {
          project_id: 'proj',
          env: 'production',
          provider: 'stripe',
          event_id: 'evt_200',
          event_type: 'customer.subscription.deleted',
          entity_id: 'sub_persist_1',
          occurred_at: '2026-12-20T10:10:00Z',
          payload: {},
        },
        () => ({ status: 'bad' }),
      )
      expect(dup.status).toBe('duplicate')

      // Fresh processor instance rejects stale out-of-order event
      const stale = await procB.processEvent(
        {
          project_id: 'proj',
          env: 'production',
          provider: 'stripe',
          event_id: 'evt_199',
          event_type: 'customer.subscription.updated',
          entity_id: 'sub_persist_1',
          occurred_at: '2026-12-20T10:00:00Z',
          payload: { status: 'active' },
        },
        () => ({ status: 'active' }),
      )
      expect(stale.status).toBe('stale_ignored')
      expect(await procB.getEntityStateAsync('sub_persist_1')).toEqual({ status: 'canceled' })

      // Fresh processor instance deduplicates same order+benefit+period under new event_id
      const dupBenefit = await procB.processEvent(
        {
          project_id: 'proj',
          env: 'production',
          provider: 'stripe',
          event_id: 'evt_201',
          event_type: 'invoice.paid',
          entity_id: 'sub_persist_1',
          occurred_at: '2026-12-20T10:12:00Z',
          order_id: 'ord_200',
          benefit_key: 'pro_credits',
          period_key: '2026-12',
          payload: {},
        },
        () => ({ status: 'active' }),
      )
      expect(dupBenefit.status).toBe('benefit_already_granted')

      // 3. SQL ResumableJobStore across two separate runner instances
      const jobStore = createSqlResumableJobStore(sql)
      const runnerA = new ResumableJobRunner(jobStore)
      const runnerB = new ResumableJobRunner(jobStore)

      let step1Runs = 0
      let step2Runs = 0
      let shouldFailStep2 = true
      const steps = [
        {
          name: 'fetch',
          run: async () => {
            step1Runs++
            return { fetched: 3 }
          },
        },
        {
          name: 'summarize',
          run: async ({ previousOutputs }: { previousOutputs: Record<string, unknown> }) => {
            step2Runs++
            if (shouldFailStep2) throw new Error('transient_llm_error')
            return { count: (previousOutputs.fetch as { fetched: number }).fetched, ok: true }
          },
        },
      ]

      const failedState = await runnerA.run('job_sql_1', steps)
      expect(failedState.status).toBe('failed')
      expect(step1Runs).toBe(1)
      expect(step2Runs).toBe(1)

      shouldFailStep2 = false
      const resumedState = await runnerB.run('job_sql_1', steps)
      expect(resumedState.status).toBe('completed')
      expect(step1Runs).toBe(1) // step 1 skipped on resume!
      expect(step2Runs).toBe(2)
      expect(resumedState.steps.summarize.output).toEqual({ count: 3, ok: true })
    } finally {
      close()
    }
  })

  it('persists DualBucketRateLimiter state via KV/Redis backing stores and integrates with EntitlementEngine', async () => {
    // Test Cloudflare KV store + rate limiter
    const cfKv = createInMemoryKvNamespace()
    const kvStore = createCloudflareKvStore(cfKv)
    const rlStore = createKvRateLimitStore(kvStore, 'test:rl:')

    let nowMs = 1_000_000
    const limiterA = new DualBucketRateLimiter({
      windowMs: 60_000,
      maxAttempts: 3,
      maxDeliveries: 2,
      now: () => nowMs,
      backingStore: rlStore,
    })
    const limiterB = new DualBucketRateLimiter({
      windowMs: 60_000,
      maxAttempts: 3,
      maxDeliveries: 2,
      now: () => nowMs,
      backingStore: rlStore,
    })

    const snap1 = await limiterA.recordAttemptAsync('user:u1', 'scan')
    expect(snap1.attempts).toBe(1)
    expect(snap1.remainingAttempts).toBe(2)

    // Second instance sees persisted attempt count
    const snap2 = await limiterB.recordAttemptAsync('user:u1', 'scan')
    expect(snap2.attempts).toBe(2)

    const del1 = await limiterB.recordDeliveryAsync('user:u1', 'scan', 'res-a')
    expect(del1.deduplicated).toBe(false)
    const del1Dup = await limiterA.recordDeliveryAsync('user:u1', 'scan', 'res-a')
    expect(del1Dup.deduplicated).toBe(true)

    expect(await limiterA.checkDeliveryAllowedAsync('user:u1', 'scan', 'res-b')).toBe(true)
    await limiterA.recordDeliveryAsync('user:u1', 'scan', 'res-b')
    expect(await limiterB.checkDeliveryAllowedAsync('user:u1', 'scan', 'res-c')).toBe(false)

    // Hitting 4th attempt throws RATE_LIMITED
    await limiterB.recordAttemptAsync('user:u1', 'scan')
    await expect(limiterA.recordAttemptAsync('user:u1', 'scan')).rejects.toBeInstanceOf(AisaasError)

    // Advancing past window resets bucket
    nowMs += 61_000
    const resetSnap = await limiterA.recordAttemptAsync('user:u1', 'scan')
    expect(resetSnap.attempts).toBe(1)

    // EntitlementEngine uses async backing store seamlessly
    const plans = defineEntitlements({ free: { scan: { enabled: true, quota: 5 } } })
    const engine = new EntitlementEngine(plans, new QuotaLedger(new InMemoryAtomicQuotaStore()), limiterB)
    const lease = await engine.require({
      actor: { kind: 'user', key: 'user:u1', userId: 'u1', role: 'user', plan: 'free' },
      feature: 'scan',
      operationId: 'op-kv-1',
      reserve: 1,
      bucket: 'attempt_and_delivery',
      resourceKey: 'doc-1',
    })
    await lease.settle()
    const finalSnap = await limiterA.getSnapshotAsync('user:u1', 'scan')
    expect(finalSnap.attempts).toBe(2)
    expect(finalSnap.deliveries).toBe(1)

    // Test RedisLike adapter (both EX arg and setex)
    const redisMap = new Map<string, string>()
    const redisCalls: unknown[][] = []
    const redis: RedisLike = {
      async get(key) {
        return redisMap.get(key) ?? null
      },
      async set(key, value, ...args) {
        redisCalls.push([key, value, ...args])
        redisMap.set(key, value)
        return 'OK'
      },
      async del(key) {
        redisMap.delete(key)
        return 1
      },
    }
    const redisKv = createRedisKvStore(redis)
    await redisKv.put('k1', 'v1', { ttlSec: 30 })
    expect(await redisKv.get('k1')).toBe('v1')
    expect(redisCalls[0]).toEqual(['k1', 'v1', 'EX', 30])
    await redisKv.delete('k1')
    expect(await redisKv.get('k1')).toBeNull()
  })
})
