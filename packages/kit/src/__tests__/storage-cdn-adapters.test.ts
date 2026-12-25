import { describe, expect, it } from 'vitest'
import { AisaasError } from '@aisaaskit/core'
import {
  buildKitStateSchemaStatements,
  createCloudflareD1Adapter,
  createMysqlAdapter,
  createNodeSqliteAdapter,
  createPostgresAdapter,
  createSqlIdempotencyStore,
  createSqlResumableJobStore,
  createSqlWebhookStore,
  type MysqlPoolLike,
  type NodeSqliteDatabaseLike,
} from '../adapters.js'
import { BillingWebhookProcessor } from '../billing.js'
import { IdempotencyStore } from '../db.js'
import { ResumableJobRunner } from '../jobs.js'
import {
  buildCacheControlHeader,
  buildOwnerStorageKey,
  createCloudflareCdnClient,
  createCloudflareR2Storage,
  createS3CompatibleStorage,
  verifyStorageReadToken,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
  type R2PutOptionsLike,
} from '../storage.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function createMockR2Bucket(): R2BucketLike {
  interface StoredEntry {
    bytes: Uint8Array
    etag: string
    uploaded: Date
    httpMetadata?: R2PutOptionsLike['httpMetadata']
    customMetadata?: Record<string, string>
  }

  const store = new Map<string, StoredEntry>()
  let versionCounter = 0

  const toObjectMeta = (key: string, entry: StoredEntry): R2ObjectLike => ({
    key,
    size: entry.bytes.byteLength,
    etag: entry.etag,
    uploaded: entry.uploaded,
    httpMetadata: entry.httpMetadata,
    customMetadata: entry.customMetadata,
  })

  return {
    async put(key, value, options) {
      let bytes: Uint8Array
      if (value === null) {
        bytes = new Uint8Array(0)
      } else if (typeof value === 'string') {
        bytes = encoder.encode(value)
      } else if (value instanceof Uint8Array) {
        bytes = new Uint8Array(value)
      } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value)
      } else {
        bytes = new Uint8Array(0)
      }
      versionCounter += 1
      const entry: StoredEntry = {
        bytes,
        etag: `etag-${versionCounter}`,
        uploaded: new Date('2026-12-21T00:00:00Z'),
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      }
      store.set(key, entry)
      return toObjectMeta(key, entry)
    },

    async get(key) {
      const entry = store.get(key)
      if (!entry) return null
      const obj: R2ObjectBodyLike = {
        ...toObjectMeta(key, entry),
        async arrayBuffer() {
          const copy = new Uint8Array(entry.bytes.byteLength)
          copy.set(entry.bytes)
          return copy.buffer
        },
        async text() {
          return decoder.decode(entry.bytes)
        },
        async json<T = unknown>() {
          return JSON.parse(decoder.decode(entry.bytes)) as T
        },
      }
      return obj
    },

    async head(key) {
      const entry = store.get(key)
      return entry ? toObjectMeta(key, entry) : null
    },

    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const key of list) {
        store.delete(key)
      }
    },

    async list(options) {
      const prefix = options?.prefix ?? ''
      const allKeys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort()
      const startIndex = options?.cursor ? Number.parseInt(options.cursor, 10) : 0
      const limit = options?.limit ?? allKeys.length
      const slice = allKeys.slice(startIndex, startIndex + limit)
      const nextIndex = startIndex + slice.length
      const truncated = nextIndex < allKeys.length
      return {
        objects: slice.map((k) => toObjectMeta(k, store.get(k)!)),
        truncated,
        cursor: truncated ? String(nextIndex) : undefined,
      }
    },
  }
}

describe('@aisaaskit/kit/storage — Cloudflare R2 first-class adapter', () => {
  it('supports put/get/head/delete/list and owner-isolated helpers with cross-owner FORBIDDEN', async () => {
    const bucket = createMockR2Bucket()
    const storage = createCloudflareR2Storage(bucket, {
      publicBaseUrl: 'https://cdn.example.com/',
    })

    expect(storage.provider).toBe('cloudflare-r2')

    const putRes = await storage.put('assets/config.json', JSON.stringify({ theme: 'dark' }), {
      contentType: 'application/json',
      cacheControl: 'public, max-age=3600',
      customMetadata: { env: 'prod' },
    })
    expect(putRes.key).toBe('assets/config.json')
    expect(putRes.contentType).toBe('application/json')
    expect(putRes.cacheControl).toBe('public, max-age=3600')
    expect(putRes.customMetadata).toEqual({ env: 'prod' })
    expect(putRes.publicUrl).toBe('https://cdn.example.com/assets/config.json')

    const headRes = await storage.head('assets/config.json')
    expect(headRes?.size).toBe(putRes.size)
    expect(headRes?.etag).toBe(putRes.etag)
    expect(await storage.head('assets/missing.json')).toBeNull()

    const got = await storage.get('assets/config.json')
    expect(got).not.toBeNull()
    expect(got?.json<{ theme: string }>()).toEqual({ theme: 'dark' })
    expect(got?.text()).toBe('{"theme":"dark"}')
    expect(await storage.get('assets/missing.json')).toBeNull()

    // Owner-isolated helpers
    const ownedA = await storage.putOwned('user_alice', 'exports', 'report.csv', 'a,b\n1,2', {
      contentType: 'text/csv',
    })
    expect(ownedA.key).toBe(buildOwnerStorageKey('user_alice', 'exports', 'report.csv'))

    const ownedB = await storage.putOwned('user_bob', 'exports', 'secret.csv', 'x,y\n9,9')
    const aliceRead = await storage.getOwned('user_alice', ownedA.key)
    expect(aliceRead?.text()).toBe('a,b\n1,2')

    // Cross-owner access must throw FORBIDDEN
    await expect(storage.getOwned('user_alice', ownedB.key)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(storage.deleteOwned('user_alice', ownedB.key)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })

    // Pagination & prefix listing
    const page1 = await storage.list({ prefix: 'owners/', limit: 1 })
    expect(page1.objects).toHaveLength(1)
    expect(page1.truncated).toBe(true)
    expect(page1.cursor).toBeDefined()

    const page2 = await storage.list({ prefix: 'owners/', limit: 1, cursor: page1.cursor })
    expect(page2.objects).toHaveLength(1)
    expect(page2.truncated).toBe(false)

    await storage.deleteOwned('user_alice', ownedA.key)
    expect(await storage.getOwned('user_alice', ownedA.key)).toBeNull()

    await storage.delete('assets/config.json')
    expect(await storage.head('assets/config.json')).toBeNull()
  })

  it('is structurally compatible with official @cloudflare/workers-types R2Bucket (overloaded get/put + R2Objects union)', async () => {
    interface CfReadableStream {
      readonly locked: boolean
      cancel(reason?: unknown): Promise<void>
    }
    interface CfR2Conditional {
      etagMatches?: string
      etagDoesNotMatch?: string
    }
    interface CfR2HTTPMetadata {
      contentType?: string
      contentLanguage?: string
      contentDisposition?: string
      contentEncoding?: string
      cacheControl?: string
      cacheExpiry?: Date
    }
    interface CfR2Object {
      readonly key: string
      readonly version: string
      readonly size: number
      readonly etag: string
      readonly httpEtag: string
      readonly uploaded: Date
      readonly httpMetadata?: CfR2HTTPMetadata
      readonly customMetadata?: Record<string, string>
      writeHttpMetadata(headers: Headers): void
    }
    interface CfR2ObjectBody extends CfR2Object {
      readonly body: CfReadableStream
      readonly bodyUsed: boolean
      arrayBuffer(): Promise<ArrayBuffer>
      bytes(): Promise<Uint8Array>
      text(): Promise<string>
      json<T>(): Promise<T>
    }
    interface CfR2GetOptions {
      onlyIf?: CfR2Conditional | Headers
      range?: { offset?: number; length?: number }
    }
    interface CfR2PutOptions {
      onlyIf?: CfR2Conditional | Headers
      httpMetadata?: CfR2HTTPMetadata | Headers
      customMetadata?: Record<string, string>
      md5?: ArrayBuffer | string
    }
    interface CfR2ListOptions {
      limit?: number
      prefix?: string
      cursor?: string
      delimiter?: string
      startAfter?: string
      include?: ('httpMetadata' | 'customMetadata')[]
    }
    type CfR2Objects = {
      objects: CfR2Object[]
      delimitedPrefixes: string[]
    } & ({ truncated: true; cursor: string } | { truncated: false })

    // Overload order A: conditional overload first, default overload second
    interface OfficialR2BucketOrderA {
      head(key: string): Promise<CfR2Object | null>
      get(
        key: string,
        options: CfR2GetOptions & { onlyIf: CfR2Conditional | Headers },
      ): Promise<CfR2ObjectBody | CfR2Object | null>
      get(key: string, options?: CfR2GetOptions): Promise<CfR2ObjectBody | null>
      put(
        key: string,
        value: CfReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
        options?: CfR2PutOptions & { onlyIf: CfR2Conditional | Headers },
      ): Promise<CfR2Object | null>
      put(
        key: string,
        value: CfReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
        options?: CfR2PutOptions,
      ): Promise<CfR2Object>
      delete(keys: string | string[]): Promise<void>
      list(options?: CfR2ListOptions): Promise<CfR2Objects>
    }

    // Overload order B: default overload first, conditional overload second
    interface OfficialR2BucketOrderB {
      head(key: string): Promise<CfR2Object | null>
      get(key: string, options?: CfR2GetOptions): Promise<CfR2ObjectBody | null>
      get(
        key: string,
        options: CfR2GetOptions & { onlyIf: CfR2Conditional | Headers },
      ): Promise<CfR2ObjectBody | CfR2Object | null>
      put(
        key: string,
        value: CfReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
        options?: CfR2PutOptions,
      ): Promise<CfR2Object>
      put(
        key: string,
        value: CfReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
        options?: CfR2PutOptions & { onlyIf: CfR2Conditional | Headers },
      ): Promise<CfR2Object | null>
      delete(keys: string | string[]): Promise<void>
      list(options?: CfR2ListOptions): Promise<CfR2Objects>
    }

    const baseObj: CfR2Object = {
      key: 'hello.txt',
      version: 'v1',
      size: 5,
      etag: 'e1',
      httpEtag: '"e1"',
      uploaded: new Date('2026-12-21T00:00:00Z'),
      httpMetadata: { contentType: 'text/plain' },
      customMetadata: { source: 'cf' },
      writeHttpMetadata() {},
    }

    const bodyObj: CfR2ObjectBody = {
      ...baseObj,
      body: { locked: false, async cancel() {} },
      bodyUsed: false,
      async arrayBuffer() {
        return encoder.encode('hello').buffer
      },
      async bytes() {
        return encoder.encode('hello')
      },
      async text() {
        return 'hello'
      },
      async json<T>() {
        return JSON.parse('"hello"') as T
      },
    }

    const bucketA: OfficialR2BucketOrderA = {
      async head() {
        return baseObj
      },
      async get() {
        return bodyObj
      },
      async put() {
        return baseObj
      },
      async delete() {},
      async list() {
        return { objects: [baseObj], delimitedPrefixes: [], truncated: false }
      },
    }

    const bucketB: OfficialR2BucketOrderB = bucketA

    // Both overload orderings must be directly assignable with zero casts
    const storageA = createCloudflareR2Storage(bucketA)
    const storageB = createCloudflareR2Storage(bucketB)

    const resA = await storageA.get('hello.txt')
    expect(resA?.text()).toBe('hello')
    const resB = await storageB.head('hello.txt')
    expect(resB?.etag).toBe('e1')
    const listed = await storageA.list()
    expect(listed.objects).toHaveLength(1)
    expect(listed.truncated).toBe(false)
  })
})

describe('@aisaaskit/kit/adapters — Node SQLite & MySQL multi-dialect SQL', () => {
  it('runs IdempotencyStore, BillingWebhookProcessor, and ResumableJobRunner end-to-end on real node:sqlite via createNodeSqliteAdapter', async () => {
    const modName = 'node:sqlite'
    const mod = (await import(modName)) as {
      DatabaseSync: new (path: string) => NodeSqliteDatabaseLike & { close(): void }
    }
    const db = new mod.DatabaseSync(':memory:')

    try {
      const sql = createNodeSqliteAdapter(db)
      expect(sql.dialect).toBe('sqlite')

      // Direct query/first/run check
      const idemStore = createSqlIdempotencyStore(sql, 'app_')
      await idemStore.init()
      const idem = new IdempotencyStore(idemStore)

      let calls = 0
      const first = await idem.execute('mint', 'req-1', { amount: 10 }, async () => {
        calls += 1
        return { minted: true, amount: 10 }
      })
      expect(first.replayed).toBe(false)
      const second = await idem.execute('mint', 'req-1', { amount: 10 }, async () => {
        calls += 1
        return { minted: false }
      })
      expect(second.replayed).toBe(true)
      expect(second.result).toEqual({ minted: true, amount: 10 })
      expect(calls).toBe(1)

      // BillingWebhookProcessor end-to-end
      const webhookStore = createSqlWebhookStore(sql, 'app_')
      await webhookStore.init()
      const processor = new BillingWebhookProcessor(webhookStore)

      const applied = await processor.processEvent(
        {
          project_id: 'demo',
          env: 'production',
          provider: 'stripe',
          event_id: 'evt_node_1',
          event_type: 'invoice.paid',
          entity_id: 'sub_node_1',
          occurred_at: '2026-12-21T12:00:00Z',
          order_id: 'ord_node_1',
          benefit_key: 'pro_seat',
          period_key: '2026-12',
          payload: { active: true },
        },
        () => ({ status: 'active' }),
      )
      expect(applied.status).toBe('applied')
      expect(applied.benefitGranted).toBe(true)

      const duplicate = await processor.processEvent(
        {
          project_id: 'demo',
          env: 'production',
          provider: 'stripe',
          event_id: 'evt_node_1',
          event_type: 'invoice.paid',
          entity_id: 'sub_node_1',
          occurred_at: '2026-12-21T12:00:00Z',
          payload: {},
        },
        () => ({ status: 'broken' }),
      )
      expect(duplicate.status).toBe('duplicate')
      expect(await processor.getEntityStateAsync('sub_node_1')).toEqual({ status: 'active' })

      // ResumableJobRunner end-to-end
      const jobStore = createSqlResumableJobStore(sql, 'app_')
      await jobStore.init()
      const runner = new ResumableJobRunner(jobStore)
      const state = await runner.run('job_sqlite_1', [
        { name: 'step1', run: async () => ({ done: 1 }) },
      ])
      expect(state.status).toBe('completed')

      // Verify query() returns rows directly
      const rows = await sql.query<{ job_id: string }>('SELECT job_id FROM app_resumable_jobs')
      expect(rows).toEqual([{ job_id: 'job_sqlite_1' }])
    } finally {
      db.close()
    }
  })

  it('generates MySQL VARCHAR(255) DDL and ON DUPLICATE KEY UPDATE / INSERT IGNORE with mock mysql2/promise pool', async () => {
    const executed: Array<{ sql: string; params?: readonly unknown[] }> = []

    const mysqlPool: MysqlPoolLike = {
      async execute(sql, values) {
        executed.push({ sql, params: values })
        if (sql.trim().toUpperCase().startsWith('SELECT')) {
          return [[{ id: 1, name: 'alice' }], []]
        }
        return [{ affectedRows: 1 }, undefined]
      },
    }

    const mysql = createMysqlAdapter(mysqlPool)
    expect(mysql.dialect).toBe('mysql')

    // Verify dialect tags on existing adapters too
    const d1Adapter = createCloudflareD1Adapter({
      prepare: () => ({
        bind() {
          return this
        },
        all: async () => ({ results: [] }),
        first: async () => null,
        run: async () => ({ success: true, meta: { changes: 0 } }),
      }),
    })
    expect(d1Adapter.dialect).toBe('sqlite')

    const pgAdapter = createPostgresAdapter({
      query: async () => ({ rows: [], rowCount: 0 }),
    })
    expect(pgAdapter.dialect).toBe('postgres')

    // Verify DDL differences across dialects
    const sqliteStmts = buildKitStateSchemaStatements('aisaas_', 'sqlite')
    expect(sqliteStmts.every((s) => s.includes('TEXT PRIMARY KEY'))).toBe(true)

    const mysqlStmts = buildKitStateSchemaStatements('aisaas_', 'mysql')
    expect(mysqlStmts).toHaveLength(5)
    for (const stmt of mysqlStmts) {
      expect(stmt).toContain('VARCHAR(255) PRIMARY KEY')
      expect(stmt).not.toContain('TEXT PRIMARY KEY')
    }

    // Basic query / first / run against mysql2 tuple format
    expect(await mysql.query('SELECT id, name FROM users WHERE id = ?', [1])).toEqual([
      { id: 1, name: 'alice' },
    ])
    expect(await mysql.first('SELECT id, name FROM users WHERE id = ?', [1])).toEqual({
      id: 1,
      name: 'alice',
    })
    expect(await mysql.run('UPDATE users SET name = ? WHERE id = ?', ['bob', 1])).toEqual({
      changes: 1,
    })

    executed.length = 0

    // Stores auto-detect mysql dialect from adapter
    const idemStore = createSqlIdempotencyStore(mysql, 'my_')
    await idemStore.init()
    await idemStore.set('op:k1', {
      key: 'op:k1',
      payloadHash: 'hash1',
      result: { ok: true },
      createdAtMs: 1_700_000_000_000,
    })

    expect(executed[0].sql).toContain('CREATE TABLE IF NOT EXISTS my_idempotency')
    expect(executed[0].sql).toContain('composite_key VARCHAR(255) PRIMARY KEY')
    expect(executed[1].sql).toContain('AS new_row')
    expect(executed[1].sql).toContain('ON DUPLICATE KEY UPDATE')
    expect(executed[1].sql).toContain('payload_hash = new_row.payload_hash')
    expect(executed[1].sql).toContain('result_json = new_row.result_json')
    expect(executed[1].sql).toContain('created_at_ms = new_row.created_at_ms')
    expect(executed[1].sql).not.toContain('VALUES(payload_hash)')
    expect(executed[1].sql).not.toContain('ON CONFLICT')

    executed.length = 0

    const webhookStore = createSqlWebhookStore(mysql, 'my_')
    await webhookStore.init()
    await webhookStore.markEvent('evt_1')
    await webhookStore.markBenefit('ben_1')
    await webhookStore.setEntityState('sub_1', {
      occurredAtMs: 1_700_000_000_000,
      eventId: 'evt_1',
      eventType: 'invoice.paid',
      state: { active: true },
    })

    expect(executed[0].sql).toContain('dedup_key VARCHAR(255) PRIMARY KEY')
    expect(executed[3].sql).toContain('INSERT IGNORE INTO my_webhook_events')
    expect(executed[4].sql).toContain('INSERT IGNORE INTO my_webhook_benefits')
    expect(executed[5].sql).toContain('AS new_row')
    expect(executed[5].sql).toContain('ON DUPLICATE KEY UPDATE')
    expect(executed[5].sql).toContain('occurred_at_ms = new_row.occurred_at_ms')
    expect(executed[5].sql).toContain('state_json = new_row.state_json')
    expect(executed[5].sql).not.toContain('VALUES(occurred_at_ms)')
    expect(executed[5].sql).not.toContain('ON CONFLICT')

    executed.length = 0

    const jobStore = createSqlResumableJobStore(mysql, 'my_')
    await jobStore.init()
    await jobStore.save({
      jobId: 'job_mysql_1',
      status: 'running',
      completedSteps: 0,
      totalSteps: 1,
      progressRatio: 0,
      preview: {},
      steps: {},
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
    })

    expect(executed[0].sql).toContain('job_id VARCHAR(255) PRIMARY KEY')
    expect(executed[1].sql).toContain('AS new_row')
    expect(executed[1].sql).toContain('ON DUPLICATE KEY UPDATE')
    expect(executed[1].sql).toContain('status = new_row.status')
    expect(executed[1].sql).toContain('state_json = new_row.state_json')
    expect(executed[1].sql).toContain('updated_at = new_row.updated_at')
    expect(executed[1].sql).not.toContain('VALUES(status)')

    // Also verify PlanetScale-style `{ rows, rowsAffected }` + query()-only pool
    const psPool: MysqlPoolLike = {
      async query(sql) {
        if (sql.startsWith('SELECT')) {
          return { rows: [{ count: 3 }], rowsAffected: 0 }
        }
        return { rows: [], rowsAffected: 4 }
      },
    }
    const ps = createMysqlAdapter(psPool)
    expect(await ps.first<{ count: number }>('SELECT COUNT(*) AS count FROM t')).toEqual({
      count: 3,
    })
    expect(await ps.run('DELETE FROM t')).toEqual({ changes: 4 })
  })

  it('is structurally compatible with official mysql2/promise Pool (mutable unknown[] values & overloads) and passes a mutable params copy', async () => {
    type ExecuteValue = string | number | boolean | Date | Uint8Array | null
    interface QueryOptionsLike {
      sql: string
      values?: unknown
    }
    interface FieldPacketLike {
      name: string
      table: string
    }
    interface Mysql2PromisePoolLike {
      execute<T = unknown[]>(sql: string, values?: unknown[]): Promise<[T, FieldPacketLike[]]>
      query<T = unknown[]>(sql: string, values?: unknown[]): Promise<[T, FieldPacketLike[]]>
    }
    interface Mysql2OverloadedPoolLike {
      execute<T = unknown[]>(sql: string): Promise<[T, FieldPacketLike[]]>
      execute<T = unknown[]>(sql: string, values: ExecuteValue[]): Promise<[T, FieldPacketLike[]]>
      execute<T = unknown[]>(options: QueryOptionsLike): Promise<[T, FieldPacketLike[]]>
      execute<T = unknown[]>(
        options: QueryOptionsLike,
        values: ExecuteValue[],
      ): Promise<[T, FieldPacketLike[]]>
      query<T = unknown[]>(sql: string): Promise<[T, FieldPacketLike[]]>
      query<T = unknown[]>(sql: string, values: ExecuteValue[]): Promise<[T, FieldPacketLike[]]>
      query<T = unknown[]>(options: QueryOptionsLike): Promise<[T, FieldPacketLike[]]>
      query<T = unknown[]>(
        options: QueryOptionsLike,
        values: ExecuteValue[],
      ): Promise<[T, FieldPacketLike[]]>
    }

    const receivedParams: unknown[][] = []
    const strictMysql2Pool: Mysql2PromisePoolLike = {
      async execute<T = unknown[]>(
        _sql: string,
        values?: unknown[],
      ): Promise<[T, FieldPacketLike[]]> {
        if (values) {
          receivedParams.push(values)
          // Mutate values in-place like mysql2 drivers may; caller readonly array must stay intact
          values.push('mutated')
        }
        return [[{ id: 42 }] as unknown as T, []]
      },
      async query<T = unknown[]>(
        _sql: string,
        values?: unknown[],
      ): Promise<[T, FieldPacketLike[]]> {
        if (values) {
          receivedParams.push(values)
        }
        return [[{ id: 42 }] as unknown as T, []]
      },
    }

    // Also verify 4-overload mysql2/promise Pool with ExecuteValue[] is directly assignable
    const checkOverloadedAssignability = (pool: Mysql2OverloadedPoolLike) =>
      createMysqlAdapter(pool)
    expect(typeof checkOverloadedAssignability).toBe('function')

    // Must be directly assignable with zero casts under strict TS
    const adapter = createMysqlAdapter(strictMysql2Pool)
    const callerParams: readonly unknown[] = Object.freeze([42, 'alice'])
    const rows = await adapter.query<{ id: number }>(
      'SELECT id FROM users WHERE id = ? AND name = ?',
      callerParams,
    )
    expect(rows).toEqual([{ id: 42 }])
    expect(callerParams).toEqual([42, 'alice'])
    expect(receivedParams).toHaveLength(1)
    expect(receivedParams[0]).not.toBe(callerParams)
    expect(receivedParams[0]).toEqual([42, 'alice', 'mutated'])
  })
})

describe('@aisaaskit/kit/storage — S3-compatible Web Crypto SigV4 adapter', () => {
  it('signs requests with AWS4-HMAC-SHA256 and supports PUT/GET/HEAD/DELETE/LIST + owned isolation', async () => {
    interface CapturedReq {
      url: string
      method: string
      headers: Record<string, string>
      body?: Uint8Array
    }
    const requests: CapturedReq[] = []
    const objects = new Map<
      string,
      { body: Uint8Array; contentType?: string; cacheControl?: string; meta: Record<string, string> }
    >()

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      const headersObj: Record<string, string> = {}
      if (init?.headers) {
        const h = new Headers(init.headers)
        h.forEach((v, k) => {
          headersObj[k.toLowerCase()] = v
        })
      }
      const bodyBytes =
        init?.body instanceof ArrayBuffer
          ? new Uint8Array(init.body)
          : init?.body instanceof Uint8Array
            ? init.body
            : undefined

      requests.push({ url, method, headers: headersObj, body: bodyBytes })

      const parsed = new URL(url)
      const bucketPrefix = '/my-bucket/'
      if (method === 'GET' && parsed.searchParams.get('list-type') === '2') {
        const prefix = parsed.searchParams.get('prefix') ?? ''
        const matching = [...objects.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
        const itemsXml = matching
          .map(
            ([k, v]) =>
              `<Contents><Key>${k.replaceAll('&', '&amp;')}</Key><Size>${v.body.byteLength}</Size><ETag>"etag-s3"</ETag><LastModified>2026-12-21T10:00:00.000Z</LastModified></Contents>`,
          )
          .join('')
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok_next_1</NextContinuationToken>${itemsXml}</ListBucketResult>`
        return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } })
      }

      const key = decodeURIComponent(parsed.pathname.slice(bucketPrefix.length))
      if (method === 'PUT') {
        const meta: Record<string, string> = {}
        for (const [hk, hv] of Object.entries(headersObj)) {
          if (hk.startsWith('x-amz-meta-')) {
            meta[hk.slice('x-amz-meta-'.length)] = hv
          }
        }
        objects.set(key, {
          body: bodyBytes ?? new Uint8Array(0),
          contentType: headersObj['content-type'],
          cacheControl: headersObj['cache-control'],
          meta,
        })
        return new Response(null, { status: 200, headers: { etag: '"abc123"' } })
      }

      if (method === 'GET') {
        const entry = objects.get(key)
        if (!entry) return new Response('NotFound', { status: 404 })
        const resHeaders: Record<string, string> = {
          etag: '"abc123"',
          'last-modified': 'Mon, 21 Dec 2026 10:00:00 GMT',
        }
        if (entry.contentType) resHeaders['content-type'] = entry.contentType
        if (entry.cacheControl) resHeaders['cache-control'] = entry.cacheControl
        for (const [mk, mv] of Object.entries(entry.meta)) {
          resHeaders[`x-amz-meta-${mk}`] = mv
        }
        const copy = new Uint8Array(entry.body.byteLength)
        copy.set(entry.body)
        return new Response(copy.buffer, { status: 200, headers: resHeaders })
      }

      if (method === 'HEAD') {
        const entry = objects.get(key)
        if (!entry) return new Response(null, { status: 404 })
        const resHeaders: Record<string, string> = {
          etag: '"abc123"',
          'content-length': String(entry.body.byteLength),
        }
        if (entry.contentType) resHeaders['content-type'] = entry.contentType
        return new Response(null, { status: 200, headers: resHeaders })
      }

      if (method === 'DELETE') {
        objects.delete(key)
        return new Response(null, { status: 204 })
      }

      return new Response('Method Not Allowed', { status: 405 })
    }

    const s3 = createS3CompatibleStorage({
      endpoint: 'https://account123.r2.cloudflarestorage.com',
      bucket: 'my-bucket',
      region: 'auto',
      accessKeyId: 'AKIA_TEST_KEY',
      secretAccessKey: 'SECRET_TEST_KEY',
      fetchImpl: mockFetch,
      now: () => new Date('2026-12-21T15:30:00Z'),
    })

    expect(s3.provider).toBe('s3-compatible')

    const putRes = await s3.put('reports/q4.json', JSON.stringify({ revenue: 4200 }), {
      contentType: 'application/json',
      cacheControl: 'private, max-age=60',
      customMetadata: { tenant: 'acme' },
    })
    expect(putRes.etag).toBe('abc123')
    expect(putRes.customMetadata).toEqual({ tenant: 'acme' })

    // Verify AWS SigV4 Authorization header structure & forbidden `host` omitted from fetch headers
    const putReq = requests[0]
    expect(putReq.method).toBe('PUT')
    expect(putReq.url).toBe('https://account123.r2.cloudflarestorage.com/my-bucket/reports/q4.json')
    expect(putReq.headers['host']).toBeUndefined()
    expect('host' in putReq.headers).toBe(false)
    expect(putReq.headers['x-amz-date']).toBe('20261221T153000Z')
    expect(putReq.headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/)
    expect(putReq.headers['authorization']).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY\/20261221\/auto\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/,
    )
    expect(putReq.headers['authorization']).toContain(';host;')
    expect(putReq.headers['x-amz-meta-tenant']).toBe('acme')

    const got = await s3.get('reports/q4.json')
    expect(got?.json<{ revenue: number }>()).toEqual({ revenue: 4200 })
    expect(got?.customMetadata).toEqual({ tenant: 'acme' })
    expect(await s3.get('reports/missing.json')).toBeNull()

    const head = await s3.head('reports/q4.json')
    expect(head?.size).toBe(putRes.size)
    expect(head?.etag).toBe('abc123')
    expect(await s3.head('reports/missing.json')).toBeNull()

    // Owned helpers + cross-owner FORBIDDEN
    const owned = await s3.putOwned('user_1', 'docs', 'a.txt', 'hello')
    expect((await s3.getOwned('user_1', owned.key))?.text()).toBe('hello')
    await expect(s3.getOwned('user_2', owned.key)).rejects.toMatchObject({ code: 'FORBIDDEN' })

    // ListObjectsV2 XML parsing
    const listed = await s3.list({ prefix: 'reports/', limit: 10 })
    expect(listed.truncated).toBe(true)
    expect(listed.cursor).toBe('tok_next_1')
    expect(listed.objects).toHaveLength(1)
    expect(listed.objects[0].key).toBe('reports/q4.json')
    expect(listed.objects[0].etag).toBe('etag-s3')

    // Delete & verify removal
    await s3.delete('reports/q4.json')
    expect(await s3.head('reports/q4.json')).toBeNull()
  })
})

describe('@aisaaskit/kit/storage — Cloudflare CDN helper', () => {
  it('builds Cache-Control presets, assetUrl with /cdn-cgi/image, signedReadUrl, cacheHeaders, and Zone Cache Purge calls', async () => {
    expect(buildCacheControlHeader('immutable')).toBe('public, max-age=31536000, immutable')
    expect(buildCacheControlHeader('public_swr', { maxAge: 120, sMaxAge: 600, swr: 3600 })).toBe(
      'public, max-age=120, s-maxage=600, stale-while-revalidate=3600',
    )
    expect(buildCacheControlHeader('public_short')).toBe('public, max-age=60, s-maxage=300')
    expect(buildCacheControlHeader('private_no_store')).toBe(
      'private, no-store, no-cache, must-revalidate',
    )

    const purgeCalls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = []
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const headers: Record<string, string> = {}
      new Headers(init?.headers).forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
      purgeCalls.push({ url, headers, body })
      return new Response(JSON.stringify({ success: true, result: { id: 'zone_123' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const cdn = createCloudflareCdnClient({
      baseUrl: 'https://assets.example.com/',
      zoneId: 'zone_123',
      apiToken: 'cf_token_abc',
      fetchImpl: mockFetch,
    })

    // Plain + versioned asset URL
    expect(cdn.assetUrl('/images/hero.png')).toBe('https://assets.example.com/images/hero.png')
    expect(cdn.assetUrl('images/hero.png', { version: 'v2' })).toBe(
      'https://assets.example.com/images/hero.png?v=v2',
    )

    // Cloudflare /cdn-cgi/image transforms
    expect(
      cdn.assetUrl('images/hero.png', {
        width: 800,
        format: 'webp',
        quality: 85,
        version: '42',
      }),
    ).toBe(
      'https://assets.example.com/cdn-cgi/image/width=800,format=webp,quality=85/images/hero.png?v=42',
    )

    // Signed read URL using signStorageReadToken
    const storageKey = buildOwnerStorageKey('user_99', 'exports', 'invoice.pdf')
    const signedUrl = await cdn.signedReadUrl({
      storageKey,
      ownerKey: 'user_99',
      secret: 'top-secret',
      pathPrefix: '/downloads',
      expiresInSec: 600,
      nowSec: 1_700_000_000,
    })
    const parsedUrl = new URL(signedUrl)
    expect(parsedUrl.origin).toBe('https://assets.example.com')
    expect(parsedUrl.pathname).toBe('/downloads/owners/user_99/exports/invoice.pdf')
    const token = parsedUrl.searchParams.get('token')
    expect(token).toBeTruthy()

    const verified = await verifyStorageReadToken({
      storageKey,
      ownerKey: 'user_99',
      token: token!,
      secret: 'top-secret',
      nowSec: 1_700_000_100,
    })
    expect(verified).toEqual({ valid: true })

    // Cache headers
    expect(cdn.cacheHeaders('immutable')).toEqual({
      'Cache-Control': 'public, max-age=31536000, immutable',
      'CDN-Cache-Control': 'public, max-age=31536000, immutable',
    })
    expect(cdn.cacheHeaders('private_no_store')).toEqual({
      'Cache-Control': 'private, no-store, no-cache, must-revalidate',
      'CDN-Cache-Control': 'no-store',
    })

    // Zone cache purge by URLs and Tags
    const urlPurge = await cdn.purgeUrls(['/images/hero.png', 'https://assets.example.com/app.js'])
    expect(urlPurge).toEqual({ ok: true, status: 200, purgedCount: 2, resultId: 'zone_123' })
    expect(purgeCalls[0].url).toBe(
      'https://api.cloudflare.com/client/v4/zones/zone_123/purge_cache',
    )
    expect(purgeCalls[0].headers['authorization']).toBe('Bearer cf_token_abc')
    expect(purgeCalls[0].body).toEqual({
      files: ['https://assets.example.com/images/hero.png', 'https://assets.example.com/app.js'],
    })

    const tagPurge = await cdn.purgeTags(['blog', 'homepage'])
    expect(tagPurge).toEqual({ ok: true, status: 200, purgedCount: 2, resultId: 'zone_123' })
    expect(purgeCalls[1].body).toEqual({ tags: ['blog', 'homepage'] })

    // Missing credentials yields clear VALIDATION_ERROR
    const readOnlyCdn = createCloudflareCdnClient({ baseUrl: 'https://assets.example.com' })
    await expect(readOnlyCdn.purgeUrls(['/a.png'])).rejects.toThrow(AisaasError)
    await expect(readOnlyCdn.purgeUrls(['/a.png'])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
    await expect(readOnlyCdn.purgeTags(['tag1'])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
  })

  it('does not double-encode percent-encoded owner keys in signedReadUrl and passes verifyStorageReadToken round-trip', async () => {
    const cdn = createCloudflareCdnClient({ baseUrl: 'https://assets.example.com' })

    const storageKey = buildOwnerStorageKey('user:alice', 'reports', 'a.csv')
    expect(storageKey).toBe('owners/user%3Aalice/reports/a.csv')

    const signedUrl = await cdn.signedReadUrl({
      storageKey,
      ownerKey: 'user:alice',
      secret: 'top-secret',
      pathPrefix: '/downloads',
      expiresInSec: 600,
      nowSec: 1_700_000_000,
    })

    expect(signedUrl).not.toContain('%253A')
    const parsedUrl = new URL(signedUrl)
    expect(parsedUrl.pathname).toBe('/downloads/owners/user%3Aalice/reports/a.csv')
    expect(parsedUrl.pathname).not.toContain('%253A')

    // Worker strips pathPrefix directly from pathname and verifies token
    const extractedKey = parsedUrl.pathname.replace(/^\/downloads\//, '')
    expect(extractedKey).toBe(storageKey)
    const token = parsedUrl.searchParams.get('token')!
    const verified = await verifyStorageReadToken({
      storageKey: extractedKey,
      ownerKey: 'user:alice',
      token,
      secret: 'top-secret',
      nowSec: 1_700_000_100,
    })
    expect(verified).toEqual({ valid: true })

    // Also verifies assetUrl preserves valid %XX while still encoding unencoded special chars
    expect(cdn.assetUrl('owners/user%3Aalice/reports/my report 100%.csv')).toBe(
      'https://assets.example.com/owners/user%3Aalice/reports/my%20report%20100%25.csv',
    )
  })

  it('chunks purgeUrls and purgeTags into batches of at most 30 items per Cloudflare API POST', async () => {
    const batches: Array<{ files?: string[]; tags?: string[] }> = []
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { files?: string[]; tags?: string[] }
      batches.push(body)
      return new Response(JSON.stringify({ success: true, result: { id: 'zone_chunked' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const cdn = createCloudflareCdnClient({
      baseUrl: 'https://assets.example.com',
      zoneId: 'zone_chunked',
      apiToken: 'cf_token_xyz',
      fetchImpl: mockFetch,
    })

    const urls35 = Array.from({ length: 35 }, (_, i) => `/img/p-${i + 1}.png`)
    const urlRes = await cdn.purgeUrls(urls35)
    expect(urlRes).toEqual({
      ok: true,
      status: 200,
      purgedCount: 35,
      resultId: 'zone_chunked',
    })
    expect(batches).toHaveLength(2)
    expect(batches[0].files).toHaveLength(30)
    expect(batches[1].files).toHaveLength(5)
    expect(batches[0].files?.[0]).toBe('https://assets.example.com/img/p-1.png')
    expect(batches[1].files?.[4]).toBe('https://assets.example.com/img/p-35.png')

    batches.length = 0

    const tags65 = Array.from({ length: 65 }, (_, i) => `tag-${i + 1}`)
    const tagRes = await cdn.purgeTags(tags65)
    expect(tagRes).toEqual({
      ok: true,
      status: 200,
      purgedCount: 65,
      resultId: 'zone_chunked',
    })
    expect(batches).toHaveLength(3)
    expect(batches[0].tags).toHaveLength(30)
    expect(batches[1].tags).toHaveLength(30)
    expect(batches[2].tags).toHaveLength(5)
  })
})
