import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createApiKeyStore } from '../api-keys.js'
import { createAstroAisaasMiddleware, renderAstroSeoHead } from '../astro.js'
import { BillingWebhookProcessor } from '../billing.js'
import { createCommerce } from '../commerce.js'
import { createCreditsLedger, createSqlCreditsLedgerStore } from '../credits.js'
import { buildEmailSubscribersSchemaStatements, createEmailCaptureHandler } from '../email.js'
import { createEdgeFlagsClient, type FlagRuleDefinition } from '../flags.js'
import {
  createNextAisaasMiddleware,
  createNextBillingWebhookHandler,
  createNextEventIngestHandler,
  NEXT_FLAGS_HEADER,
  NEXT_QA_HEADER,
} from '../next.js'
import {
  convertPostgresParamsToQuestionMarks,
  createDrizzleSqlAdapter,
  createPrismaSqlAdapter,
  translateSqlPlaceholders,
} from '../orm.js'
import { hmacSha256Hex } from '../_crypto.js'

/**
 * In-memory Postgres-compatible SQL engine backed by node:sqlite so we can
 * assert that EVERY query reaching Postgres uses `$1, $2, ...` placeholders
 * (zero raw `?` leaked) while running real CreditsLedger / ApiKeyStore / Email SQL!
 */
function createSqliteBackedPgVerifier() {
  const sqlite = new DatabaseSync(':memory:')
  const executedSqls: string[] = []

  const runPgSql = (pgSql: string, params: readonly unknown[] = []) => {
    executedSqls.push(pgSql)
    // Assert no raw `?` placeholders leaked outside string literals / comments
    const strippedStrings = pgSql.replace(/'(?:''|[^'])*'/g, "''")
    expect(strippedStrings, `Unexpected '?' placeholder in Postgres SQL:\n${pgSql}`).not.toContain('?')

    // Translate Postgres-specific bits back to SQLite for execution in test DB
    const sqliteSql = convertPostgresParamsToQuestionMarks(pgSql).replace(/\s+FOR\s+UPDATE\b/gi, '')
    const trimmed = sqliteSql.trim().toUpperCase()
    if (
      trimmed.startsWith('SELECT') ||
      trimmed.startsWith('WITH') ||
      trimmed.startsWith('PRAGMA')
    ) {
      const rows = sqlite.prepare(sqliteSql).all(...(params as any[]))
      return { rows, rowCount: rows.length }
    }
    if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
      sqlite.exec(trimmed)
      return { rows: [], rowCount: 0 }
    }
    const res = sqlite.prepare(sqliteSql).run(...(params as any[]))
    return { rows: [], rowCount: Number(res.changes ?? 0) }
  }

  return { sqlite, executedSqls, runPgSql }
}

describe('Cross-Stack Adapters (@aisaaskit/kit/orm, /next, /astro)', () => {
  describe('ORM adapters (orm.ts)', () => {
    it('translates ? <-> $1 placeholders safely while ignoring string literals, identifiers, and comments', () => {
      const input = `
        SELECT 'is this a question? yes?' AS q, "col?" -- comment ?
        /* block ? */
        FROM items WHERE id = ? AND status = ? AND note != 'don''t ?'
      `
      const pg = translateSqlPlaceholders(input, 'postgres')
      expect(pg).toContain("SELECT 'is this a question? yes?' AS q, \"col?\" -- comment ?")
      expect(pg).toContain('/* block ? */')
      expect(pg).toContain("WHERE id = $1 AND status = $2 AND note != 'don''t ?'")

      const sqlite = translateSqlPlaceholders(
        `SELECT '$1', "$2" /* $3 */ -- $4\nFROM items WHERE id = $1 AND status = $2`,
        'sqlite',
      )
      expect(sqlite).toContain("SELECT '$1', \"$2\" /* $3 */ -- $4")
      expect(sqlite).toContain('WHERE id = ? AND status = ?')
    })

    it('runs CreditsLedger, ApiKeyStore, and Email cleanly through createDrizzleSqlAdapter (Postgres)', async () => {
      const { executedSqls, runPgSql } = createSqliteBackedPgVerifier()
      const pgClient = {
        async query(text: string, values?: readonly unknown[]) {
          return runPgSql(text, values ?? [])
        },
        async connect() {
          return {
            async query(text: string, values?: readonly unknown[]) {
              return runPgSql(text, values ?? [])
            },
            release() {},
          }
        },
      }
      // Mimic drizzle-orm/node-postgres instance exposing $client
      const drizzlePg = { $client: pgClient, _: { dialect: 'pg' } }
      const adapter = createDrizzleSqlAdapter(drizzlePg)
      expect(adapter.dialect).toBe('postgres')

      // 1. CreditsLedger full lifecycle on Postgres Drizzle adapter
      const ledgerStore = createSqlCreditsLedgerStore(adapter)
      const ledger = createCreditsLedger(ledgerStore)
      await ledger.init()
      await ledger.grant({
        grantId: 'pg_g1',
        accountId: 'acct_pg',
        source: 'topup',
        amount: 50,
      })
      const resv = await ledger.reserve({
        operationId: 'pg_op1',
        accountId: 'acct_pg',
        feature: 'gen',
        amount: 12,
      })
      expect(resv.status).toBe('reserved')
      const commit = await ledger.commit('pg_op1', { actualAmount: 10 })
      expect(commit.balanceAfter).toBe(40)

      // 2. ApiKeyStore on Postgres Drizzle adapter
      const keyStore = createApiKeyStore(adapter)
      await keyStore.init()
      const created = await keyStore.createKey({ accountId: 'acct_pg', scopes: ['ai:run'] })
      const verified = await keyStore.verifyKey(created.plaintextKey, {
        requiredScopes: ['ai:run'],
      })
      expect(verified.ok).toBe(true)

      // 3. Email capture on Postgres Drizzle adapter
      for (const stmt of buildEmailSubscribersSchemaStatements()) {
        await adapter.run(stmt)
      }
      const emailHandler = createEmailCaptureHandler({
        db: adapter,
      })
      const subRes = await emailHandler.handleSubscribe(
        new Request('https://example.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'pguser@example.com', source: 'landing' }),
        }),
      )
      expect(subRes.status).toBe(200)
      expect(await subRes.json()).toMatchObject({ ok: true })
      expect(executedSqls.some((s) => s.includes('$1'))).toBe(true)
    })

    it('supports Drizzle direct execute()/transaction() without $client and SQLite dialect preservation', async () => {
      const seen: Array<{ sql: string; params: unknown[] }> = []
      let txUsed = false
      const drizzleExecOnly = {
        dialect: 'pg',
        async execute(query: { sql: string; params: unknown[] }) {
          seen.push({ sql: query.sql, params: query.params })
          return { rows: [{ ok: 1 }], rowCount: 1 }
        },
        async transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
          txUsed = true
          return fn(drizzleExecOnly)
        },
      }
      const pgAdapter = createDrizzleSqlAdapter(drizzleExecOnly)
      const rows = await pgAdapter.query('SELECT * FROM t WHERE a = ? AND b = ?', ['x', 2])
      expect(rows).toEqual([{ ok: 1 }])
      expect(seen[0]).toEqual({ sql: 'SELECT * FROM t WHERE a = $1 AND b = $2', params: ['x', 2] })

      await pgAdapter.batch!([
        { sql: 'UPDATE t SET a = ? WHERE id = ?', params: ['y', 1] },
        { sql: 'DELETE FROM t WHERE id = ?', params: [2] },
      ])
      expect(txUsed).toBe(true)
      expect(seen[1].sql).toBe('UPDATE t SET a = $1 WHERE id = $2')
    })

    it('builds lexical-aware Drizzle queryChunks without corrupting ? or $1 inside string literals, identifiers, or comments', async () => {
      const capturedPg: Array<{ sql: string; params: unknown[]; queryChunks: unknown[] }> = []
      const pgAdapter = createDrizzleSqlAdapter({
        dialect: 'pg',
        async execute(query: { sql: string; params: unknown[]; queryChunks: unknown[] }) {
          capturedPg.push(query)
          return { rows: [] }
        },
      })
      await pgAdapter.query(
        `SELECT '$100' AS price, "$2" -- comment $3\n/* block $4 */ FROM items WHERE id = ? AND tag = ?`,
        ['item_1', 'sale'],
      )
      expect(capturedPg[0].sql).toBe(
        `SELECT '$100' AS price, "$2" -- comment $3\n/* block $4 */ FROM items WHERE id = $1 AND tag = $2`,
      )
      expect(capturedPg[0].queryChunks).toEqual([
        { value: [`SELECT '$100' AS price, "$2" -- comment $3\n/* block $4 */ FROM items WHERE id = `] },
        'item_1',
        { value: [' AND tag = '] },
        'sale',
        { value: [''] },
      ])

      const capturedSqlite: Array<{ sql: string; params: unknown[]; queryChunks: unknown[] }> = []
      const sqliteAdapter = createDrizzleSqlAdapter({
        dialect: 'sqlite',
        async all(query: { sql: string; params: unknown[]; queryChunks: unknown[] }) {
          capturedSqlite.push(query)
          return []
        },
      })
      await sqliteAdapter.query(
        `SELECT 'ok?' AS status, "col?" -- comment ?\n/* block ? */ FROM items WHERE id = ?`,
        ['item_2'],
      )
      expect(capturedSqlite[0].sql).toBe(
        `SELECT 'ok?' AS status, "col?" -- comment ?\n/* block ? */ FROM items WHERE id = ?`,
      )
      expect(capturedSqlite[0].queryChunks).toEqual([
        { value: [`SELECT 'ok?' AS status, "col?" -- comment ?\n/* block ? */ FROM items WHERE id = `] },
        'item_2',
        { value: [''] },
      ])
    })

    it('runs CreditsLedger and ApiKeyStore through createPrismaSqlAdapter with Postgres $1 translation & $transaction', async () => {
      const { executedSqls, runPgSql } = createSqliteBackedPgVerifier()
      let txCount = 0
      const prismaMock = {
        _engineConfig: { activeProvider: 'postgresql' },
        async $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> {
          return runPgSql(query, values).rows as T
        },
        async $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number> {
          return runPgSql(query, values).rowCount
        },
        async $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
          txCount += 1
          return fn(prismaMock)
        },
      }

      const adapter = createPrismaSqlAdapter(prismaMock)
      expect(adapter.dialect).toBe('postgres')

      const ledger = createCreditsLedger(createSqlCreditsLedgerStore(adapter))
      await ledger.init()
      await ledger.grant({
        grantId: 'pr_g1',
        accountId: 'acct_prisma',
        source: 'topup',
        amount: 25,
      })
      await ledger.reserve({
        operationId: 'pr_op1',
        accountId: 'acct_prisma',
        feature: 'gen',
        amount: 5,
      })
      const commit = await ledger.commit('pr_op1')
      expect(commit.balanceAfter).toBe(20)
      expect(txCount).toBeGreaterThan(0)
      expect(executedSqls.some((s) => s.includes('$1'))).toBe(true)

      const keyStore = createApiKeyStore(adapter)
      await keyStore.init()
      const created = await keyStore.createKey({ accountId: 'acct_prisma', scopes: ['*'] })
      expect((await keyStore.verifyKey(created.plaintextKey)).ok).toBe(true)

      // SQLite dialect override preserves `?`
      const sqliteSeen: string[] = []
      const sqlitePrisma = createPrismaSqlAdapter(
        {
          async $queryRawUnsafe<T = unknown>(q: string) {
            sqliteSeen.push(q)
            return [] as T
          },
          async $executeRawUnsafe(q: string) {
            sqliteSeen.push(q)
            return 1
          },
        },
        'sqlite',
      )
      await sqlitePrisma.query('SELECT * FROM users WHERE id = ?', ['u1'])
      expect(sqliteSeen[0]).toBe('SELECT * FROM users WHERE id = ?')
    })
  })

  describe('Next.js adapters (next.ts)', () => {
    it('createNextAisaasMiddleware propagates QA isolation and zero-CLS experiment cookies', async () => {
      const ruleset: FlagRuleDefinition[] = [
        {
          flag_key: 'pricing_v2',
          kind: 'variant',
          enabled: true,
          rollout_percent: 100,
          variants: [
            { key: 'control', weight: 50 },
            { key: 'treatment', weight: 50 },
          ],
          rules: [],
        },
      ]
      const flagsClient = createEdgeFlagsClient({
        projectId: 'next-proj',
        env: 'production',
        initialRuleset: ruleset,
      })

      let capturedForwardedHeaders: Headers | null = null
      const mw = createNextAisaasMiddleware({
        flagsClient,
        flagKeys: ['pricing_v2'],
        nextResponse: {
          next(init) {
            capturedForwardedHeaders = init?.request?.headers ?? null
            return new Response(null, { status: 200 })
          },
        },
      })

      const req = new Request('https://app.example.com/pricing?utm_source=qa')
      const res = await mw(req)

      expect(res.headers.get(NEXT_QA_HEADER)).toBe('1')
      expect(capturedForwardedHeaders?.get(NEXT_QA_HEADER)).toBe('1')
      const flagsHeader = capturedForwardedHeaders?.get(NEXT_FLAGS_HEADER)
      expect(flagsHeader).toBeTruthy()
      const parsedFlags = JSON.parse(flagsHeader!)
      expect(['control', 'treatment']).toContain(parsedFlags.pricing_v2)

      const setCookies = res.headers.getSetCookie
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie') ?? '']
      const joinedCookies = setCookies.join('; ')
      expect(joinedCookies).toContain('aisaas_qa=1')
      expect(joinedCookies).toContain('aisaas_exp=')
      expect(joinedCookies).toContain('aisaas_vid=')
    })

    it('createNextEventIngestHandler forwards /api/e batches to Console /events/batch with QA isolation', async () => {
      const forwardedPayloads: unknown[] = []
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { events: Array<{ event_id: string }> }
        forwardedPayloads.push(body)
        return new Response(
          JSON.stringify({
            accepted: body.events.map((e) => e.event_id),
            duplicates: [],
            rejected: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      })

      const postHandler = createNextEventIngestHandler({
        baseUrl: 'https://console.aisaaskit.app',
        projectId: 'next-proj',
        env: 'production',
        token: 'tok-next',
        fetchImpl: fetchMock as unknown as typeof fetch,
      })

      // Single event from QA request
      const res = await postHandler(
        new Request('https://app.example.com/api/e?utm_source=qa', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-vercel-ip-country': 'US',
          },
          body: JSON.stringify({
            event_name: 'pricing_viewed',
            visitor_id: 'v_123',
            path: '/pricing',
          }),
        }),
      )

      expect(res.status).toBe(200)
      const json = (await res.json()) as { ok: boolean; accepted: number }
      expect(json).toMatchObject({ ok: true, accepted: 1 })

      const batch = (forwardedPayloads[0] as { events: Array<Record<string, unknown>> }).events
      expect(batch[0]).toMatchObject({
        project_id: 'next-proj',
        env: 'production',
        event_name: 'pricing_viewed',
        visitor_id: 'v_123',
        country: 'US',
        is_internal: true,
        traffic: 'internal',
      })

      // Invalid JSON -> 400
      const badJson = await postHandler(
        new Request('https://app.example.com/api/e', { method: 'POST', body: '{bad' }),
      )
      expect(badJson.status).toBe(400)
    })

    it('createNextBillingWebhookHandler verifies Stripe signatures in both direct and Commerce modes', async () => {
      const secret = 'whsec_test_next_123'
      const nowSec = 1_700_000_000
      const stripePayload = JSON.stringify({
        id: 'evt_next_1',
        type: 'checkout.session.completed',
        created: nowSec,
        data: {
          object: {
            id: 'cs_test_1',
            mode: 'payment',
            payment_status: 'paid',
            amount_total: 1900,
            currency: 'usd',
            client_reference_id: 'user:next_1',
            metadata: { account_id: 'user:next_1', plan: 'pro' },
          },
        },
      })
      const sigHex = await hmacSha256Hex(secret, `${nowSec}.${stripePayload}`)
      const validHeader = `t=${nowSec},v1=${sigHex}`

      // 1. Direct provider mode with BillingWebhookProcessor dedup
      const appliedEvents: string[] = []
      const processor = new BillingWebhookProcessor()
      const directHandler = createNextBillingWebhookHandler({
        provider: 'stripe',
        webhookSecret: secret,
        projectId: 'next-proj',
        env: 'production',
        nowSeconds: () => nowSec,
        processor,
        onEvent: async (ev) => {
          appliedEvents.push(ev.event_id)
        },
      })

      // Tampered signature -> 401
      const badRes = await directHandler(
        new Request('https://app.example.com/api/billing/webhook', {
          method: 'POST',
          headers: { 'stripe-signature': `t=${nowSec},v1=0000` },
          body: stripePayload,
        }),
      )
      expect(badRes.status).toBe(401)

      // Valid signature -> 200 applied
      const ok1 = await directHandler(
        new Request('https://app.example.com/api/billing/webhook', {
          method: 'POST',
          headers: { 'stripe-signature': validHeader },
          body: stripePayload,
        }),
      )
      expect(ok1.status).toBe(200)
      expect(await ok1.json()).toMatchObject({ ok: true, applied: true, duplicate: false })

      // Replay -> 200 duplicate (idempotent!)
      const ok2 = await directHandler(
        new Request('https://app.example.com/api/billing/webhook', {
          method: 'POST',
          headers: { 'stripe-signature': validHeader },
          body: stripePayload,
        }),
      )
      expect(ok2.status).toBe(200)
      expect(await ok2.json()).toMatchObject({ ok: true, duplicate: true, applied: false })
      expect(appliedEvents).toEqual(['evt_next_1'])

      // 2. Commerce mode delegates signature check to Commerce instance
      const commerce = createCommerce({
        plans: [{ id: 'pro', name: 'Pro', amountCents: 1900, currency: 'USD', mode: 'one_time' }],
        provider: 'stripe',
      })
      const commerceHandler = createNextBillingWebhookHandler({
        commerce,
        env: {
          STRIPE_WEBHOOK_SECRET: secret,
          ENVIRONMENT: 'production',
        },
      })
      const commerceBad = await commerceHandler(
        new Request('https://app.example.com/api/billing/webhook', {
          method: 'POST',
          headers: { 'stripe-signature': `t=${nowSec},v1=deadbeef` },
          body: stripePayload,
        }),
      )
      expect(commerceBad.status).toBe(401)
    })
  })

  describe('Astro adapters (astro.ts)', () => {
    it('createAstroAisaasMiddleware handles QA isolation, BingSiteAuth.xml, UTF-8 headers, and locals.aisaas flags', async () => {
      const flagsClient = createEdgeFlagsClient({
        projectId: 'astro-proj',
        env: 'production',
        initialRuleset: [
          {
            flag_key: 'hero_layout',
            kind: 'variant',
            enabled: true,
            rollout_percent: 100,
            variants: [{ key: 'compact', weight: 100 }],
            rules: [],
          },
        ],
      })

      const mw = createAstroAisaasMiddleware({
        flagsClient,
        flagKeys: ['hero_layout'],
        bingSiteAuthKey: 'BING_KEY_123<&>',
      })

      // 1. Direct /BingSiteAuth.xml responder with XML escaping + UTF-8 header
      const bingRes = await mw(
        {
          request: new Request('https://site.com/BingSiteAuth.xml'),
          locals: {},
        },
        () => new Response('not found', { status: 404 }),
      )
      expect(bingRes.status).toBe(200)
      expect(bingRes.headers.get('content-type')).toBe('application/xml; charset=utf-8')
      expect(await bingRes.text()).toContain('<user>BING_KEY_123&lt;&amp;&gt;</user>')

      // 2. Static text /llms.txt UTF-8 charset enforcement
      const llmsRes = await mw(
        {
          request: new Request('https://site.com/llms.txt'),
          locals: {},
        },
        () =>
          new Response('# llms.txt — 中文', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
      )
      expect(llmsRes.headers.get('content-type')).toBe('text/plain; charset=utf-8')

      // 3. Normal page with QA query param populates locals.aisaas + zero-CLS bootstrap + Set-Cookie
      const locals: Record<string, any> = {}
      const pageRes = await mw(
        {
          request: new Request('https://site.com/?internal=1'),
          locals,
        },
        () => new Response('<html></html>', { status: 200 }),
      )
      expect(locals.aisaas.isQa).toBe(true)
      expect(locals.aisaas.assignments).toEqual({ hero_layout: 'compact' })
      expect(locals.aisaas.flagBootstrap.htmlAttributes['data-exp-hero-layout']).toBe('compact')
      expect(locals.aisaas.flagBootstrap.scriptTag).toContain('__AISAAS_FLAGS__')
      expect(pageRes.headers.get('x-aisaas-qa')).toBe('1')
    })

    it('renderAstroSeoHead outputs canonical, hreflang, OG, XSS-safe JSON-LD, msvalidate.01, and optional bootstrap', () => {
      const html = renderAstroSeoHead({
        title: 'Name Tracing Generator',
        brandSuffix: ' | NTS',
        description: 'Print custom tracing sheets <free> & fast',
        canonicalUrl: 'https://nametracingsheets.com/en/generator',
        env: 'production',
        alternates: [
          { hreflang: 'en', href: 'https://nametracingsheets.com/en/generator' },
          { hreflang: 'es', href: 'https://nametracingsheets.com/es/generator' },
        ],
        defaultLocaleHref: 'https://nametracingsheets.com/en/generator',
        ogImage: 'https://nametracingsheets.com/og.png',
        ogSiteName: 'Name Tracing Sheets',
        ogLocale: 'en_US',
        twitterSite: '@nametracing',
        msvalidate: 'ABCDEF0123456789" onclick="evil()',
        googleSiteVerification: 'GSC_TOKEN_99',
        jsonLd: {
          '@context': 'https://schema.org',
          '@type': 'WebApplication',
          name: 'NTS </script><script>alert(1)</script>',
        },
        flagBootstrap: { hero_layout: 'compact' },
      })

      expect(html).toContain('<title>Name Tracing Generator | NTS</title>')
      expect(html).toContain('<link rel="canonical" href="https://nametracingsheets.com/en/generator" />')
      expect(html).toContain('hreflang="es" href="https://nametracingsheets.com/es/generator"')
      expect(html).toContain('hreflang="x-default"')
      expect(html).toContain('<meta property="og:site_name" content="Name Tracing Sheets" />')
      expect(html).toContain('<meta property="og:locale" content="en_US" />')
      expect(html).toContain('<meta name="twitter:site" content="@nametracing" />')
      expect(html).toContain(
        '<meta name="msvalidate.01" content="ABCDEF0123456789&quot; onclick=&quot;evil()" />',
      )
      expect(html).toContain('<meta name="google-site-verification" content="GSC_TOKEN_99" />')
      // XSS-safe JSON-LD + zero-CLS script
      expect(html).not.toContain('</script><script>alert(1)')
      expect(html).toContain('window.__AISAAS_FLAGS__')

      // Non-production env always enforces noindex, nofollow
      const sandboxHtml = renderAstroSeoHead({
        title: 'Sandbox',
        description: 'Preview',
        canonicalUrl: 'https://preview.example.com/',
        env: 'sandbox',
      })
      expect(sandboxHtml).toContain('<meta name="robots" content="noindex, nofollow" />')
    })
  })
})
