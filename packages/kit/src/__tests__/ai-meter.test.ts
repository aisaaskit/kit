import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type KeyValueStore,
} from '../adapters.js'
import {
  BudgetExceededError,
  DistributedCostBreaker,
  buildDistributedCostBreakerSchemaStatements,
  createVercelAiMeterMiddleware,
  estimateAiUsageCostUsd,
  isBudgetExceededError,
  wrapAnthropicClient,
  wrapOpenAIClient,
  type AiMeterUsageEvent,
} from '../ai-meter.js'
import {
  createDashboardUsageCostForwarder,
  type DashboardUsageCostRecord,
} from '../analytics.js'

function createMemoryKv(): KeyValueStore & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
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

async function createMockD1(): Promise<{
  d1: D1DatabaseLike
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

function createCapturingForwarder() {
  const forwarded: DashboardUsageCostRecord[] = []
  const urls: string[] = []
  const forwarder = createDashboardUsageCostForwarder({
    baseUrl: 'https://console.aisaaskit.app',
    projectId: 'proj_test',
    env: 'production',
    token: 'tok_test_123',
    fetchImpl: async (input, init) => {
      urls.push(String(input))
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        records?: DashboardUsageCostRecord[]
      }
      const records = body.records ?? []
      forwarded.push(...records)
      return new Response(
        JSON.stringify({
          accepted: records.map((r) => r.attempt_id),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
  })
  return { forwarder, forwarded, urls }
}

describe('@aisaaskit/kit/ai-meter', () => {
  describe('estimateAiUsageCostUsd', () => {
    it('computes cost from BUILTIN_MODEL_PRICING including gateway-prefixed & dated model names', () => {
      const r1 = estimateAiUsageCostUsd({
        model: 'openai/gpt-4o-mini-2025-01-01',
        provider: 'openai',
        inputTokens: 1_000_000,
        outputTokens: 500_000,
      })
      // gpt-4o-mini: $0.15/1M in, $0.60/1M out => 0.15 + 0.30 = 0.45
      expect(r1.pricingSource).toBe('builtin')
      expect(r1.costEstimated).toBe(false)
      expect(r1.costUsd).toBeCloseTo(0.45, 6)

      const r2 = estimateAiUsageCostUsd({
        model: 'claude-3-5-haiku-20241022',
        provider: 'anthropic',
        inputTokens: 250_000,
        outputTokens: 100_000,
      })
      // claude-3-5-haiku: $0.8/1M in, $4.0/1M out => 0.2 + 0.4 = 0.6
      expect(r2.pricingSource).toBe('builtin')
      expect(r2.costUsd).toBeCloseTo(0.6, 6)
    })

    it('supports custom pricing overrides and fallback pricing', () => {
      const custom = estimateAiUsageCostUsd({
        model: 'my-custom-model',
        inputTokens: 100_000,
        outputTokens: 50_000,
        pricing: { 'my-custom-model': { inputPer1M: 1.0, outputPer1M: 2.0 } },
      })
      expect(custom.pricingSource).toBe('configured')
      expect(custom.costUsd).toBeCloseTo(0.2, 6)

      const fallback = estimateAiUsageCostUsd({
        model: 'unlisted-model-x',
        inputTokens: 100_000,
        outputTokens: 0,
      })
      expect(fallback.pricingSource).toBe('fallback')
      expect(fallback.costEstimated).toBe(true)
      expect(fallback.costUsd).toBeGreaterThan(0)
    })
  })

  describe('DistributedCostBreaker', () => {
    let d1Setup: { d1: D1DatabaseLike; close: () => void } | null = null

    beforeEach(() => {
      d1Setup = null
    })

    afterEach(() => {
      d1Setup?.close()
    })

    it('persists spend across KV-backed cold-start instances and enforces hourly/daily user & global caps', async () => {
      const kv = createMemoryKv()
      const fixedNow = () => new Date('2026-12-31T14:30:00.000Z')

      const breakerA = new DistributedCostBreaker({
        kv,
        globalDailyCapUsd: 10,
        globalHourlyCapUsd: 4,
        userDailyCapUsd: 2,
        userHourlyCapUsd: 1,
        now: fixedNow,
      })

      const res1 = await breakerA.checkAndReserve({
        actorId: 'user:alice',
        estimatedCostUsd: 0.6,
      })
      // Actual cost was lower ($0.40) -> settles delta -$0.20
      const settled = await res1.settle(0.4, 'attempt-1')
      expect(settled.recorded).toBe(true)
      expect(settled.deltaUsd).toBeCloseTo(-0.2, 6)
      expect(settled.snapshot.userHourlyUsd).toBeCloseTo(0.4, 6)
      expect(settled.snapshot.globalDailyUsd).toBeCloseTo(0.4, 6)

      // Deduplicated repeat settlement does not double-count
      const dup = await breakerA.recordCost({
        actorId: 'user:alice',
        costUsd: 0.4,
        dedupKey: 'attempt-1',
      })
      expect(dup.deduplicated).toBe(true)
      expect(dup.recorded).toBe(false)

      // Cold start: brand new breaker reading the same KV store sees persisted $0.40!
      const breakerB = new DistributedCostBreaker({
        kv,
        globalDailyCapUsd: 10,
        globalHourlyCapUsd: 4,
        userDailyCapUsd: 2,
        userHourlyCapUsd: 1,
        now: fixedNow,
      })
      const snap = await breakerB.getSpend({ actorId: 'user:alice' })
      expect(snap.userHourlyUsd).toBeCloseTo(0.4, 6)
      expect(snap.userDailyUsd).toBeCloseTo(0.4, 6)

      // Exceeding user hourly cap ($0.40 + $0.70 > $1.00) throws structured BUDGET_EXCEEDED
      try {
        await breakerB.checkAndReserve({
          actorId: 'user:alice',
          estimatedCostUsd: 0.7,
        })
        expect.unreachable('Should have thrown BudgetExceededError')
      } catch (err) {
        expect(isBudgetExceededError(err)).toBe(true)
        expect(err).toBeInstanceOf(BudgetExceededError)
        const be = err as BudgetExceededError
        expect(be.code).toBe('BUDGET_EXCEEDED')
        expect(be.status).toBe(429)
        expect(be.scope).toBe('user')
        expect(be.window).toBe('hourly')
        expect(be.actorId).toBe('user:alice')
        expect(be.limitUsd).toBe(1)
        expect(be.currentSpendUsd).toBeCloseTo(0.4, 6)
        expect(be.retryAfterSec).toBe(1800) // 30 min until 15:00 UTC
      }

      // Release refunds reservation cleanly
      const res2 = await breakerB.checkAndReserve({
        actorId: 'user:bob',
        estimatedCostUsd: 0.9,
      })
      expect((await breakerB.getSpend({ actorId: 'user:bob' })).userHourlyUsd).toBeCloseTo(0.9, 6)
      const rel = await res2.release()
      expect(rel.released).toBe(true)
      expect(rel.refundedUsd).toBeCloseTo(0.9, 6)
      expect((await breakerB.getSpend({ actorId: 'user:bob' })).userHourlyUsd).toBeCloseTo(0, 6)
    })

    it('persists spend in SQL / D1 adapter and enforces global daily cap across actors', async () => {
      d1Setup = await createMockD1()
      const adapter = createCloudflareD1Adapter(d1Setup.d1)
      expect(buildDistributedCostBreakerSchemaStatements().length).toBe(3)

      const breaker = new DistributedCostBreaker({
        db: adapter,
        globalDailyCapUsd: 1.5,
        now: () => new Date('2026-12-31T23:00:00.000Z'),
      })
      await breaker.init()

      await breaker.recordCost({ actorId: 'user:u1', costUsd: 1.0, dedupKey: 'k1' })
      await breaker.recordCost({ actorId: 'user:u2', costUsd: 0.4, dedupKey: 'k2' })

      // Re-instantiate over same SQL DB
      const breaker2 = new DistributedCostBreaker({
        db: adapter,
        globalDailyCapUsd: 1.5,
        now: () => new Date('2026-12-31T23:00:00.000Z'),
      })
      const snap = await breaker2.getSpend({ actorId: 'user:u1' })
      expect(snap.globalDailyUsd).toBeCloseTo(1.4, 6)
      expect(snap.userDailyUsd).toBeCloseTo(1.0, 6)

      await expect(
        breaker2.checkAndReserve({ actorId: 'user:u3', estimatedCostUsd: 0.2 }),
      ).rejects.toMatchObject({
        code: 'BUDGET_EXCEEDED',
        scope: 'global',
        window: 'daily',
        limitUsd: 1.5,
      })
    })

    it('v0.8.1 regressions: uses GREATEST(...) on PostgreSQL, prevents concurrent double-release via SQL CAS, and enforces atomic SQL checkAndReserve under concurrency', async () => {
      // 1. PostgreSQL dialect SQL uses GREATEST(...) instead of 2-arg MAX(...)
      const pgExecuted: string[] = []
      const pgAdapter = {
        dialect: 'postgres' as const,
        async query<T = Record<string, unknown>>() {
          return [] as T[]
        },
        async first<T = Record<string, unknown>>() {
          return null as T | null
        },
        async run(sql: string) {
          pgExecuted.push(sql)
          return { changes: 1 }
        },
        async batch(stmts: readonly { sql: string; params?: readonly unknown[] }[]) {
          for (const s of stmts) pgExecuted.push(s.sql)
          return stmts.map(() => ({ changes: 1 }))
        },
      }
      const pgBreaker = new DistributedCostBreaker({
        db: pgAdapter,
        globalDailyCapUsd: 10,
        now: () => new Date('2026-12-31T14:00:00.000Z'),
      })
      await pgBreaker.recordCost({ actorId: 'user:pg', costUsd: 0.5 })
      await pgBreaker.checkAndReserve({ actorId: 'user:pg', estimatedCostUsd: 0.2 })
      const deltaSqls = pgExecuted.filter((s) => s.includes('spend_usd =') && s.includes('spend_usd + ?'))
      expect(deltaSqls.length).toBeGreaterThan(0)
      for (const s of deltaSqls) {
        expect(s).toContain('GREATEST(0,')
        expect(s).not.toMatch(/\bMAX\s*\(/i)
      }

      // 2. Concurrent releaseReservation on SQLite/D1 only refunds ONCE (atomic CAS changes === 1)
      d1Setup = await createMockD1()
      const adapter = createCloudflareD1Adapter(d1Setup.d1)
      const breaker = new DistributedCostBreaker({
        db: adapter,
        globalDailyCapUsd: 1.0,
        userDailyCapUsd: 1.0,
        now: () => new Date('2026-12-31T14:00:00.000Z'),
      })
      await breaker.init()

      // Seed $0.40 existing spend + $0.30 reservation => total $0.70
      await breaker.recordCost({ actorId: 'user:cas', costUsd: 0.4, dedupKey: 'seed-1' })
      const resv = await breaker.checkAndReserve({
        actorId: 'user:cas',
        estimatedCostUsd: 0.3,
        reservationId: 'res_cas_1',
      })
      expect((await breaker.getSpend({ actorId: 'user:cas' })).globalDailyUsd).toBeCloseTo(0.7, 6)

      // Fire 5 concurrent release calls on the same reservationId
      const releases = await Promise.all([
        resv.release(),
        resv.release(),
        resv.release(),
        breaker.releaseReservation('res_cas_1'),
        breaker.releaseReservation('res_cas_1'),
      ])
      expect(releases.filter((r) => r.released)).toHaveLength(1)
      expect(releases.filter((r) => !r.released)).toHaveLength(4)
      // Spend must drop from $0.70 -> $0.40 (refunded ONCE, NOT double-decremented to $0.10 or $0.00!)
      const afterRelease = await breaker.getSpend({ actorId: 'user:cas' })
      expect(afterRelease.globalDailyUsd).toBeCloseTo(0.4, 6)
      expect(afterRelease.userDailyUsd).toBeCloseTo(0.4, 6)

      // 3. Concurrent checkAndReserve racing against remaining $0.60 budget ($0.40 each -> max 1 succeeds!)
      const raceResults = await Promise.allSettled([
        breaker.checkAndReserve({ actorId: 'user:cas', estimatedCostUsd: 0.4, reservationId: 'race_1' }),
        breaker.checkAndReserve({ actorId: 'user:cas', estimatedCostUsd: 0.4, reservationId: 'race_2' }),
        breaker.checkAndReserve({ actorId: 'user:cas', estimatedCostUsd: 0.4, reservationId: 'race_3' }),
      ])
      const fulfilled = raceResults.filter((r) => r.status === 'fulfilled')
      const rejected = raceResults.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(2)
      for (const r of rejected) {
        expect(isBudgetExceededError(r.reason)).toBe(true)
      }
      expect((await breaker.getSpend({ actorId: 'user:cas' })).globalDailyUsd).toBeCloseTo(0.8, 6)
    })

    it('v0.8.2 regression: replaying an active reservationId never pollutes spend buckets (pending_apply -> reserved atomic 3-step)', async () => {
      d1Setup = await createMockD1()
      const adapter = createCloudflareD1Adapter(d1Setup.d1)
      const breaker = new DistributedCostBreaker({
        db: adapter,
        globalDailyCapUsd: 10,
        now: () => new Date('2027-01-01T03:00:00.000Z'),
      })
      await breaker.init()

      // 1. Reserve r1 ($1) successfully
      const r1 = await breaker.checkAndReserve({
        actorId: 'user:replay',
        reservationId: 'r1',
        estimatedCostUsd: 1,
      })
      expect((await breaker.getSpend({ actorId: 'user:replay' })).globalDailyUsd).toBeCloseTo(1, 6)

      // 2. Replay active r1 with huge cost ($100 > $10 cap) BEFORE release:
      //    must reject with BUDGET_EXCEEDED and leave globalDaily strictly at $1 (NOT $101!)
      await expect(
        breaker.checkAndReserve({
          actorId: 'user:replay',
          reservationId: 'r1',
          estimatedCostUsd: 100,
        }),
      ).rejects.toMatchObject({
        code: 'BUDGET_EXCEEDED',
        scope: 'global',
        window: 'daily',
      })
      const afterAttackReplay = await breaker.getSpend({ actorId: 'user:replay' })
      expect(afterAttackReplay.globalDailyUsd).toBeCloseTo(1, 6)
      expect(afterAttackReplay.globalHourlyUsd).toBeCloseTo(1, 6)
      expect(afterAttackReplay.userDailyUsd).toBeCloseTo(1, 6)

      // 3. Normal retry with same active r1 ($1 <= $10 cap) BEFORE release:
      //    must reject with IDEMPOTENCY_CONFLICT and still leave globalDaily strictly at $1 (NOT $2!)
      await expect(
        breaker.checkAndReserve({
          actorId: 'user:replay',
          reservationId: 'r1',
          estimatedCostUsd: 1,
        }),
      ).rejects.toMatchObject({
        code: 'IDEMPOTENCY_CONFLICT',
      })
      const afterNormalRetry = await breaker.getSpend({ actorId: 'user:replay' })
      expect(afterNormalRetry.globalDailyUsd).toBeCloseTo(1, 6)
      expect(afterNormalRetry.globalHourlyUsd).toBeCloseTo(1, 6)
      expect(afterNormalRetry.userDailyUsd).toBeCloseTo(1, 6)

      // 4. Release r1 -> spend cleanly drops back to $0
      const released = await r1.release()
      expect(released.released).toBe(true)
      expect(released.refundedUsd).toBeCloseTo(1, 6)
      const afterRelease = await breaker.getSpend({ actorId: 'user:replay' })
      expect(afterRelease.globalDailyUsd).toBeCloseTo(0, 6)
      expect(afterRelease.globalHourlyUsd).toBeCloseTo(0, 6)
      expect(afterRelease.userDailyUsd).toBeCloseTo(0, 6)
    })
  })

  describe('wrapOpenAIClient', () => {
    it('intercepts chat.completions.create (non-streaming & streaming) and forwards usage-costs to Console', async () => {
      const { forwarder, forwarded, urls } = createCapturingForwarder()
      const events: AiMeterUsageEvent[] = []
      const kv = createMemoryKv()
      const costBreaker = new DistributedCostBreaker({ kv, userDailyCapUsd: 5 })

      const mockOpenAi = {
        apiKey: 'sk-test',
        chat: {
          completions: {
            async create(params: Record<string, unknown>) {
              if (params.stream) {
                return {
                  async *[Symbol.asyncIterator]() {
                    yield { model: 'gpt-4o-mini', choices: [{ delta: { content: 'Hello ' } }] }
                    yield { model: 'gpt-4o-mini', choices: [{ delta: { content: 'world' } }] }
                    yield {
                      model: 'gpt-4o-mini',
                      choices: [],
                      usage: { prompt_tokens: 1000, completion_tokens: 500 },
                    }
                  },
                }
              }
              return {
                id: 'chatcmpl_1',
                model: 'gpt-4o-mini',
                choices: [{ message: { content: 'ok' } }],
                usage: { prompt_tokens: 2000, completion_tokens: 1000 },
              }
            },
          },
        },
        responses: {
          async create(params: Record<string, unknown>) {
            if (params.stream) {
              return {
                async *[Symbol.asyncIterator]() {
                  yield { type: 'response.output_text.delta', delta: 'Hi' }
                  yield {
                    type: 'response.completed',
                    response: {
                      model: 'gpt-4o',
                      usage: { input_tokens: 1000, output_tokens: 200 },
                    },
                  }
                },
              }
            }
            return {
              id: 'resp_1',
              model: 'gpt-4o',
              usage: { input_tokens: 4000, output_tokens: 1000 },
            }
          },
        },
      }

      const client = wrapOpenAIClient(mockOpenAi, {
        forwarder,
        projectId: 'proj_test',
        env: 'production',
        actorId: 'user:u_42',
        feature: 'rewrite_copy',
        costBreaker,
        onUsage: (ev) => {
          events.push(ev)
        },
      })

      // Non-proxied properties stay intact
      expect(client.apiKey).toBe('sk-test')

      // 1. chat.completions.create non-streaming
      const res1 = await client.chat.completions.create({ model: 'gpt-4o-mini', messages: [] })
      expect(res1.id).toBe('chatcmpl_1')
      expect(forwarded).toHaveLength(1)
      expect(urls[0]).toBe(
        'https://console.aisaaskit.app/v1/projects/proj_test/environments/production/usage-costs/batch',
      )
      expect(forwarded[0]).toMatchObject({
        actor_key: 'user:u_42',
        feature: 'rewrite_copy',
        provider: 'openai',
        model: 'gpt-4o-mini',
        tokens_in: 2000,
        tokens_out: 1000,
        ok: true,
      })
      // 2000 * 0.15/1M + 1000 * 0.60/1M = 0.0003 + 0.0006 = 0.0009
      expect(forwarded[0].cost_usd).toBeCloseTo(0.0009, 6)

      // 2. chat.completions.create streaming
      const stream = await client.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [],
        stream: true,
      })
      const chunks: unknown[] = []
      for await (const c of stream) {
        chunks.push(c)
      }
      expect(chunks).toHaveLength(3)
      expect(events).toHaveLength(2)
      expect(events[1].inputTokens).toBe(1000)
      expect(events[1].outputTokens).toBe(500)
      expect(events[1].costUsd).toBeCloseTo(0.00045, 6)

      // 3. responses.create non-streaming
      const resp1 = await client.responses.create({ model: 'gpt-4o', input: 'hi' })
      expect(resp1.id).toBe('resp_1')
      expect(events[2].model).toBe('gpt-4o')
      expect(events[2].inputTokens).toBe(4000)
      expect(events[2].outputTokens).toBe(1000)
      // 4000 * 2.5/1M + 1000 * 10/1M = 0.01 + 0.01 = 0.02
      expect(events[2].costUsd).toBeCloseTo(0.02, 6)

      // 4. responses.create streaming
      const rStream = await client.responses.create({
        model: 'gpt-4o',
        input: 'hi',
        stream: true,
      })
      for await (const _chunk of rStream) {
        // consume stream
      }
      expect(events).toHaveLength(4)
      expect(events[3].inputTokens).toBe(1000)
      expect(events[3].outputTokens).toBe(200)
      expect(events[3].costUsd).toBeCloseTo(0.0045, 6)

      // Total spend recorded in distributed breaker
      const spend = await costBreaker.getSpend({ actorId: 'user:u_42' })
      expect(spend.userDailyUsd).toBeCloseTo(0.0009 + 0.00045 + 0.02 + 0.0045, 5)
    })

    it('releases reservation and reports error record when upstream throws', async () => {
      const { forwarder, forwarded } = createCapturingForwarder()
      const costBreaker = new DistributedCostBreaker({ userHourlyCapUsd: 1 })
      const mockOpenAi = {
        chat: {
          completions: {
            async create() {
              const err = new Error('upstream 503') as Error & { status: number }
              err.status = 503
              throw err
            },
          },
        },
      }
      const client = wrapOpenAIClient(mockOpenAi, {
        forwarder,
        actorId: 'user:err1',
        costBreaker,
        estimatedCostUsd: 0.25,
      })

      await expect(
        client.chat.completions.create({ model: 'gpt-4o-mini', messages: [] }),
      ).rejects.toThrow('upstream 503')

      expect(forwarded).toHaveLength(1)
      expect(forwarded[0].ok).toBe(false)
      expect(forwarded[0].error_code).toBe('HTTP_503')
      // Reservation was refunded on failure
      expect((await costBreaker.getSpend({ actorId: 'user:err1' })).userHourlyUsd).toBe(0)
    })
  })

  describe('wrapAnthropicClient', () => {
    it('intercepts messages.create for both non-streaming and streaming calls', async () => {
      const { forwarder, forwarded } = createCapturingForwarder()
      const events: AiMeterUsageEvent[] = []

      const mockAnthropic = {
        messages: {
          async create(params: Record<string, unknown>) {
            if (params.stream) {
              return {
                async *[Symbol.asyncIterator]() {
                  yield {
                    type: 'message_start',
                    message: {
                      model: 'claude-3-7-sonnet-20250219',
                      usage: { input_tokens: 1000, output_tokens: 1 },
                    },
                  }
                  yield {
                    type: 'content_block_delta',
                    delta: { type: 'text_delta', text: 'Answer' },
                  }
                  yield {
                    type: 'message_delta',
                    usage: { output_tokens: 400 },
                  }
                  yield { type: 'message_stop' }
                },
              }
            }
            return {
              id: 'msg_1',
              model: 'claude-3-5-haiku-20241022',
              usage: { input_tokens: 5000, output_tokens: 1000 },
            }
          },
        },
      }

      const client = wrapAnthropicClient(mockAnthropic, {
        forwarder,
        actorId: () => 'user:anth_1',
        feature: 'summarize_doc',
        onUsage: (e) => {
          events.push(e)
        },
      })

      const res = await client.messages.create({ model: 'claude-3-5-haiku', messages: [] })
      expect(res.id).toBe('msg_1')
      expect(events[0]).toMatchObject({
        actorId: 'user:anth_1',
        feature: 'summarize_doc',
        provider: 'anthropic',
        inputTokens: 5000,
        outputTokens: 1000,
      })
      // 5000*0.8/1M + 1000*4/1M = 0.004 + 0.004 = 0.008
      expect(events[0].costUsd).toBeCloseTo(0.008, 6)

      const stream = await client.messages.create({
        model: 'claude-3-7-sonnet',
        messages: [],
        stream: true,
      })
      for await (const _ev of stream) {
        // drain
      }
      expect(events).toHaveLength(2)
      expect(events[1].inputTokens).toBe(1000)
      expect(events[1].outputTokens).toBe(400)
      // 1000*3/1M + 400*15/1M = 0.003 + 0.006 = 0.009
      expect(events[1].costUsd).toBeCloseTo(0.009, 6)
      expect(forwarded).toHaveLength(2)
    })
  })

  describe('createVercelAiMeterMiddleware', () => {
    it('supports Vercel AI SDK v4 and v5 wrapGenerate and wrapStream plus costBreaker gating', async () => {
      const { forwarder, forwarded } = createCapturingForwarder()
      const events: AiMeterUsageEvent[] = []
      const costBreaker = new DistributedCostBreaker({ userDailyCapUsd: 0.05 })

      const middleware = createVercelAiMeterMiddleware({
        forwarder,
        actorId: 'user:vercel_1',
        feature: 'chat_assistant',
        costBreaker,
        estimatedCostUsd: 0.01,
        onUsage: (e) => {
          events.push(e)
        },
      })

      // 1. Vercel AI SDK v4 wrapGenerate ({ promptTokens, completionTokens })
      const v4Gen = await middleware.wrapGenerate({
        params: { prompt: [] },
        model: { modelId: 'gpt-4o-mini', provider: 'openai.chat' },
        doGenerate: async () => ({
          text: 'Hello v4',
          usage: { promptTokens: 10_000, completionTokens: 2_000 },
        }),
      })
      expect(v4Gen.text).toBe('Hello v4')
      expect(events[0].inputTokens).toBe(10_000)
      expect(events[0].outputTokens).toBe(2_000)
      expect(events[0].costUsd).toBeCloseTo(0.0027, 6)

      // 2. Vercel AI SDK v5 wrapGenerate ({ inputTokens: { total }, outputTokens: { total } })
      const v5Gen = await middleware.wrapGenerate({
        params: { prompt: [] },
        model: { modelId: 'gemini-2.5-flash', provider: 'google' },
        doGenerate: async () => ({
          text: 'Hello v5',
          response: { modelId: 'gemini-2.5-flash' },
          usage: { inputTokens: { total: 20_000 }, outputTokens: { total: 4_000 } },
        }),
      })
      expect(v5Gen.text).toBe('Hello v5')
      expect(events[1].inputTokens).toBe(20_000)
      expect(events[1].outputTokens).toBe(4_000)
      // 20000*0.3/1M + 4000*2.5/1M = 0.006 + 0.01 = 0.016
      expect(events[1].costUsd).toBeCloseTo(0.016, 6)

      // 3. Vercel AI SDK v5 wrapStream
      const sourceStream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'response-metadata', modelId: 'gpt-4o' })
          controller.enqueue({ type: 'text-delta', textDelta: 'Hi ' })
          controller.enqueue({ type: 'text-delta', textDelta: 'there' })
          controller.enqueue({
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: 4_000, outputTokens: 1_000 },
          })
          controller.close()
        },
      })

      const streamResult = await middleware.wrapStream({
        params: { prompt: [] },
        model: { modelId: 'gpt-4o', provider: 'openai' },
        doStream: async () => ({ stream: sourceStream }),
      })

      const received: unknown[] = []
      const reader = streamResult.stream.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        received.push(value)
      }
      expect(received).toHaveLength(4)
      expect(events).toHaveLength(3)
      expect(events[2].model).toBe('gpt-4o')
      expect(events[2].costUsd).toBeCloseTo(0.02, 6)
      expect(forwarded).toHaveLength(3)

      // 4. Cost breaker blocks when userDailyCapUsd ($0.05) would be exceeded (current ~$0.0387 + est $0.02 > $0.05)
      const strictMw = createVercelAiMeterMiddleware({
        actorId: 'user:vercel_1',
        costBreaker,
        estimatedCostUsd: 0.02,
      })
      let upstreamCalled = false
      await expect(
        strictMw.wrapGenerate({
          params: {},
          model: { modelId: 'gpt-4o' },
          doGenerate: async () => {
            upstreamCalled = true
            return { text: 'nope' }
          },
        }),
      ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED', scope: 'user', window: 'daily' })
      expect(upstreamCalled).toBe(false)
    })
  })
})
