import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1DatabaseLike, D1PreparedStatementLike } from '../adapters.js'
import {
  EMAIL_SUBSCRIBERS_SCHEMA_SQL,
  createEmailSender,
  runLifecycleDripBatch,
  type SendEmailInput,
  type SendEmailResult,
} from '../email.js'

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

  return {
    d1: {
      prepare: (query: string) => makeStmt(query),
      async exec(query: string) {
        db.exec(query)
      },
    },
    db,
    close: () => db.close(),
  }
}

describe('@aisaaskit/kit/email hardening: drip lock, fetch timeout, and header injection guards', () => {
  let d1: D1DatabaseLike
  let sqliteDb: NodeSqliteDatabase
  let closeDb: () => void

  beforeEach(async () => {
    const setup = await createMockD1OverSqlite()
    d1 = setup.d1
    sqliteDb = setup.db
    closeDb = setup.close
    sqliteDb.exec(EMAIL_SUBSCRIBERS_SCHEMA_SQL)
  })

  afterEach(() => {
    closeDb()
  })

  it('prevents concurrent runLifecycleDripBatch workers from double-sending the same subscriber step', async () => {
    sqliteDb
      .prepare(
        `INSERT INTO email_subscribers (
          id, email, status, source, unsubscribe_token, metadata_json, subscribed_at, updated_at
        ) VALUES ('sub_race', 'race@example.com', 'active', 'web', 'tok_race', '{}', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
      )
      .run()

    let observedStatusDuringSend: string | undefined
    let providerCalls = 0
    const slowSender = {
      provider: 'resend' as const,
      async send(_input: SendEmailInput): Promise<SendEmailResult> {
        providerCalls += 1
        const row = sqliteDb
          .prepare('SELECT status FROM email_sends WHERE subscriber_id = ? AND sequence_step = ?')
          .get('sub_race', 'day0_welcome') as { status?: string } | undefined
        observedStatusDuringSend = row?.status
        // Yield to event loop so concurrent batch runs while this send is in-flight
        await new Promise((r) => setTimeout(r, 30))
        return {
          ok: true,
          provider: 'resend',
          status: 'sent',
          messageId: `re_race_${providerCalls}`,
          headers: {},
        }
      },
    }

    const [batchA, batchB] = await Promise.all([
      runLifecycleDripBatch({
        db: d1,
        sender: slowSender,
        step: 'day0_welcome',
        kind: 'welcome',
        appName: 'RaceApp',
        baseUrl: 'https://raceapp.example.com',
      }),
      runLifecycleDripBatch({
        db: d1,
        sender: slowSender,
        step: 'day0_welcome',
        kind: 'welcome',
        appName: 'RaceApp',
        baseUrl: 'https://raceapp.example.com',
      }),
    ])

    // Claim must have persisted status='sending' BEFORE provider call
    expect(observedStatusDuringSend).toBe('sending')
    // Only ONE worker may actually call the provider
    expect(providerCalls).toBe(1)
    expect(batchA.sentCount + batchB.sentCount).toBe(1)
    expect(batchA.processedCount + batchB.processedCount).toBe(1)

    const finalRow = sqliteDb
      .prepare('SELECT status, provider_message_id, attempts FROM email_sends WHERE subscriber_id = ?')
      .get('sub_race')
    expect(finalRow).toEqual({
      status: 'sent',
      provider_message_id: 're_race_1',
      attempts: 1,
    })
  })

  it('transitions claimed row to failed when sender throws or fails, allowing a later batch to reclaim and succeed', async () => {
    sqliteDb
      .prepare(
        `INSERT INTO email_subscribers (
          id, email, status, source, unsubscribe_token, metadata_json, subscribed_at, updated_at
        ) VALUES ('sub_retry', 'retry@example.com', 'active', 'web', 'tok_retry', '{}', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
      )
      .run()

    let attemptNum = 0
    const flakySender = {
      provider: 'resend' as const,
      async send(): Promise<SendEmailResult> {
        attemptNum += 1
        if (attemptNum === 1) {
          throw new Error('unexpected transport crash')
        }
        return {
          ok: true,
          provider: 'resend',
          status: 'sent',
          messageId: 're_recovered_2',
          headers: {},
        }
      },
    }

    const first = await runLifecycleDripBatch({
      db: d1,
      sender: flakySender,
      step: 'day1_nudge',
      kind: 'activation_nudge',
      appName: 'RetryApp',
      baseUrl: 'https://retryapp.example.com',
      maxAttempts: 3,
      retryBaseDelayMs: 0,
    })
    expect(first.failedCount).toBe(1)
    expect(first.sentCount).toBe(0)

    const afterFail = sqliteDb
      .prepare('SELECT status, error, attempts FROM email_sends WHERE subscriber_id = ?')
      .get('sub_retry')
    expect(afterFail).toEqual({
      status: 'failed',
      error: 'unexpected transport crash',
      attempts: 1,
    })

    // Concurrent retry batches: only ONE should reclaim the failed row and succeed
    const [r1, r2] = await Promise.all([
      runLifecycleDripBatch({
        db: d1,
        sender: flakySender,
        step: 'day1_nudge',
        kind: 'activation_nudge',
        appName: 'RetryApp',
        baseUrl: 'https://retryapp.example.com',
        maxAttempts: 3,
        retryBaseDelayMs: 0,
      }),
      runLifecycleDripBatch({
        db: d1,
        sender: flakySender,
        step: 'day1_nudge',
        kind: 'activation_nudge',
        appName: 'RetryApp',
        baseUrl: 'https://retryapp.example.com',
        maxAttempts: 3,
        retryBaseDelayMs: 0,
      }),
    ])
    expect(r1.sentCount + r2.sentCount).toBe(1)
    expect(attemptNum).toBe(2)

    const afterSuccess = sqliteDb
      .prepare('SELECT status, provider_message_id, attempts FROM email_sends WHERE subscriber_id = ?')
      .get('sub_retry')
    expect(afterSuccess).toEqual({
      status: 'sent',
      provider_message_id: 're_recovered_2',
      attempts: 2,
    })
  })

  it('passes AbortSignal timeout on both resend and webhook fetch calls', async () => {
    const capturedSignals: Array<AbortSignal | null | undefined> = []
    const fetchMock: typeof fetch = async (_url, init) => {
      capturedSignals.push(init?.signal)
      return new Response(JSON.stringify({ id: 'msg_sig_1' }), { status: 200 })
    }

    const resendSender = createEmailSender({
      provider: 'resend',
      apiKey: 're_key',
      from: 'App <hello@example.com>',
      fetchImpl: fetchMock,
    })
    const webhookSender = createEmailSender({
      provider: 'webhook',
      webhookUrl: 'https://hooks.example.com/mail',
      from: 'App <hello@example.com>',
      fetchImpl: fetchMock,
    })

    await resendSender.send({ to: 'a@example.com', subject: 'Hi', html: '<p>Hi</p>' })
    await webhookSender.send({ to: 'b@example.com', subject: 'Hi', html: '<p>Hi</p>' })

    expect(capturedSignals).toHaveLength(2)
    expect(capturedSignals[0]).toBeInstanceOf(AbortSignal)
    expect(capturedSignals[1]).toBeInstanceOf(AbortSignal)
  })

  it('rejects CR/LF/NUL header injection in defaultHeaders and input.headers before any network call', async () => {
    const fetchSpy = vi.fn()

    expect(() =>
      createEmailSender({
        provider: 'resend',
        apiKey: 're_key',
        from: 'App <hello@example.com>',
        defaultHeaders: { 'X-Custom': 'ok\r\nBcc: evil@example.com' },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
    ).toThrow(/CR\/LF\/NUL/i)

    expect(() =>
      createEmailSender({
        provider: 'resend',
        apiKey: 're_key',
        from: 'App <hello@example.com>',
        defaultHeaders: { 'X-Bad\nName': 'value' },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
    ).toThrow(/header name|CR\/LF\/NUL/i)

    const sender = createEmailSender({
      provider: 'resend',
      apiKey: 're_key',
      from: 'App <hello@example.com>',
      defaultHeaders: { 'X-Tenant': 'acme' },
      fetchImpl: fetchSpy as unknown as typeof fetch,
    })

    await expect(
      sender.send({
        to: 'a@example.com',
        subject: 'Safe Subject',
        html: '<p>Safe</p>',
        headers: { 'X-Campaign': 'launch\nX-Injected: evil' },
      }),
    ).rejects.toThrow(/CR\/LF\/NUL/i)

    await expect(
      sender.send({
        to: 'a@example.com',
        subject: 'Safe Subject',
        html: '<p>Safe</p>',
        headers: { 'X-Null': 'val\0ue' },
      }),
    ).rejects.toThrow(/CR\/LF\/NUL/i)

    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
