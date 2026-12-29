import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from '../adapters.js'
import {
  EMAIL_SUBSCRIBERS_SCHEMA_SQL,
  buildEmailSubscribersSchemaStatements,
  buildLifecycleEmailTemplate,
  createEmailCaptureHandler,
  createEmailSender,
  generateUnsubscribeToken,
  isValidEmail,
  normalizeEmail,
  runLifecycleDripBatch,
  type EmailSubscribedHookContext,
  type LifecycleEmailKind,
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

  const d1: D1DatabaseLike = {
    prepare: (query: string) => makeStmt(query),
    async exec(query: string) {
      db.exec(query)
    },
  }

  return { d1, db, close: () => db.close() }
}

describe('@aisaaskit/kit/email', () => {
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

  describe('DDL schema & constraints', () => {
    it('creates email_subscribers and email_sends idempotently and enforces unique & status constraints', () => {
      // Re-running DDL must be idempotent
      expect(() => sqliteDb.exec(EMAIL_SUBSCRIBERS_SCHEMA_SQL)).not.toThrow()
      expect(buildEmailSubscribersSchemaStatements().length).toBeGreaterThanOrEqual(2)

      const now = '2026-12-24T00:00:00.000Z'
      sqliteDb
        .prepare(
          `INSERT INTO email_subscribers (
            id, email, status, source, utm_source, utm_medium, utm_campaign,
            unsubscribe_token, metadata_json, subscribed_at, unsubscribed_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run('sub_1', 'alice@example.com', 'active', 'web', 'g', 'cpc', 'launch', 'tok_1', '{}', now, now)

      // Unique email constraint
      expect(() =>
        sqliteDb
          .prepare(
            `INSERT INTO email_subscribers (
              id, email, status, unsubscribe_token, metadata_json, subscribed_at, updated_at
            ) VALUES (?, ?, 'active', ?, '{}', ?, ?)`,
          )
          .run('sub_2', 'alice@example.com', 'tok_2', now, now),
      ).toThrow()

      // Unique unsubscribe_token constraint
      expect(() =>
        sqliteDb
          .prepare(
            `INSERT INTO email_subscribers (
              id, email, status, unsubscribe_token, metadata_json, subscribed_at, updated_at
            ) VALUES (?, ?, 'active', ?, '{}', ?, ?)`,
          )
          .run('sub_3', 'bob@example.com', 'tok_1', now, now),
      ).toThrow()

      // Status CHECK constraint
      expect(() =>
        sqliteDb
          .prepare(
            `INSERT INTO email_subscribers (
              id, email, status, unsubscribe_token, metadata_json, subscribed_at, updated_at
            ) VALUES (?, ?, 'invalid_status', ?, '{}', ?, ?)`,
          )
          .run('sub_4', 'carol@example.com', 'tok_4', now, now),
      ).toThrow()

      // email_sends UNIQUE(subscriber_id, sequence_step)
      sqliteDb
        .prepare(
          `INSERT INTO email_sends (
            send_id, subscriber_id, sequence_step, kind, provider, provider_message_id, status, error, sent_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run('send_1', 'sub_1', 'day0_welcome', 'welcome', 'resend', 're_1', 'sent', now)

      expect(() =>
        sqliteDb
          .prepare(
            `INSERT INTO email_sends (
              send_id, subscriber_id, sequence_step, kind, provider, provider_message_id, status, error, sent_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run('send_2', 'sub_1', 'day0_welcome', 'welcome', 'resend', 're_2', 'sent', now),
      ).toThrow()
    })
  })

  describe('normalizeEmail, isValidEmail, generateUnsubscribeToken', () => {
    it('normalizes and validates emails strictly', () => {
      expect(normalizeEmail('  Alice+Tag@Example.COM \n')).toBe('alice+tag@example.com')

      expect(isValidEmail('alice@example.com')).toBe(true)
      expect(isValidEmail('  Alice.Smith+promo@sub.example.co.uk  ')).toBe(true)

      expect(isValidEmail('')).toBe(false)
      expect(isValidEmail('not-an-email')).toBe(false)
      expect(isValidEmail('a@localhost')).toBe(false)
      expect(isValidEmail('a..b@example.com')).toBe(false)
      expect(isValidEmail('.a@example.com')).toBe(false)
      expect(isValidEmail('a@example..com')).toBe(false)
      expect(isValidEmail('a@-example.com')).toBe(false)
      expect(isValidEmail('a b@example.com')).toBe(false)
      expect(isValidEmail('a@example.com\r\nBcc: evil@example.com')).toBe(false)
      expect(isValidEmail(`${'a'.repeat(65)}@example.com`)).toBe(false)
    })

    it('generates unique URL-safe unsubscribe tokens', () => {
      const t1 = generateUnsubscribeToken()
      const t2 = generateUnsubscribeToken()
      expect(t1).not.toBe(t2)
      expect(t1.length).toBeGreaterThanOrEqual(32)
      expect(t1).toMatch(/^[A-Za-z0-9_-]+$/)
    })
  })

  describe('createEmailCaptureHandler', () => {
    it('subscribes via JSON, fires onSubscribed hook, and supports idempotent re-subscribe', async () => {
      const hookCalls: EmailSubscribedHookContext[] = []
      let tick = 0
      const times = [
        new Date('2026-12-24T10:00:00.000Z'),
        new Date('2026-12-24T10:05:00.000Z'),
        new Date('2026-12-24T10:10:00.000Z'),
        new Date('2026-12-24T10:15:00.000Z'),
      ]

      const handler = createEmailCaptureHandler({
        db: d1,
        appName: 'AngleCue',
        now: () => times[Math.min(tick++, times.length - 1)],
        onSubscribed: (ctx) => {
          hookCalls.push(ctx)
        },
      })

      // 1. Fresh JSON subscribe
      const res1 = await handler.handleRequest(
        new Request('https://anglecue.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            email: '  Alice@Example.com ',
            name: 'Alice',
            source: 'hero_cta',
            utm_source: 'google',
            utm_medium: 'organic',
            utm_campaign: 'ig_hook',
            metadata: { plan: 'free' },
          }),
        }),
      )
      expect(res1.status).toBe(200)
      const body1 = (await res1.json()) as Record<string, unknown>
      expect(body1.ok).toBe(true)
      expect(body1.isNew).toBe(true)
      expect(body1.resubscribed).toBe(false)
      expect(typeof body1.subscriberId).toBe('string')

      expect(hookCalls).toHaveLength(1)
      expect(hookCalls[0].subscriber.email).toBe('alice@example.com')
      expect(hookCalls[0].subscriber.metadata).toEqual({ plan: 'free', name: 'Alice' })
      expect(hookCalls[0].subscriber.utmSource).toBe('google')
      const originalToken = hookCalls[0].subscriber.unsubscribeToken
      const originalId = hookCalls[0].subscriber.id

      // 2. Duplicate subscribe while active -> idempotent, preserves id & token
      const res2 = await handler.handleSubscribe(
        new Request('https://anglecue.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            email: 'alice@example.com',
            metadata: { locale: 'en' },
          }),
        }),
      )
      expect(res2.status).toBe(200)
      const body2 = (await res2.json()) as Record<string, unknown>
      expect(body2.isNew).toBe(false)
      expect(body2.resubscribed).toBe(false)
      expect(body2.subscriberId).toBe(originalId)
      expect(hookCalls[1].subscriber.unsubscribeToken).toBe(originalToken)
      expect(hookCalls[1].subscriber.metadata).toEqual({
        plan: 'free',
        name: 'Alice',
        locale: 'en',
      })

      // 3. RFC 8058 One-Click POST unsubscribe
      const unsubRes = await handler.handleRequest(
        new Request(
          `https://anglecue.com/api/email/unsubscribe?token=${encodeURIComponent(originalToken)}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: 'List-Unsubscribe=One-Click',
          },
        ),
      )
      expect(unsubRes.status).toBe(200)
      const unsubBody = (await unsubRes.json()) as Record<string, unknown>
      expect(unsubBody).toEqual({
        ok: true,
        status: 'unsubscribed',
        email: 'alice@example.com',
        alreadyUnsubscribed: false,
      })

      const rowAfterUnsub = sqliteDb
        .prepare('SELECT status, unsubscribed_at FROM email_subscribers WHERE id = ?')
        .get(originalId)
      expect(rowAfterUnsub?.status).toBe('unsubscribed')
      expect(rowAfterUnsub?.unsubscribed_at).toBe('2026-12-24T10:10:00.000Z')

      // 4. Unauthenticated POST /subscribe after unsubscribe requires confirmation token (202 confirmation_required)
      const unconfirmedResub = await handler.handleSubscribe(
        new Request('https://anglecue.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'alice@example.com' }),
        }),
      )
      expect(unconfirmedResub.status).toBe(202)
      const unconfirmedBody = (await unconfirmedResub.json()) as Record<string, unknown>
      expect(unconfirmedBody.confirmationRequired).toBe(true)
      expect(unconfirmedBody.subscribed).toBe(false)

      // 4b. Re-subscribe WITH confirmation token -> reactivates cleanly
      const res3 = await handler.handleSubscribe(
        new Request('https://anglecue.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'alice@example.com', confirm_token: originalToken }),
        }),
      )
      expect(res3.status).toBe(200)
      const body3 = (await res3.json()) as Record<string, unknown>
      expect(body3.isNew).toBe(false)
      expect(body3.resubscribed).toBe(true)

      const rowAfterResub = sqliteDb
        .prepare('SELECT status, unsubscribed_at FROM email_subscribers WHERE id = ?')
        .get(originalId)
      expect(rowAfterResub?.status).toBe('active')
      expect(rowAfterResub?.unsubscribed_at).toBeNull()
    })

    it('supports form-urlencoded subscribe, SqlDatabaseAdapter, and silent honeypot rejection', async () => {
      const onSubscribed = vi.fn()
      const adapter = createCloudflareD1Adapter(d1)
      const handler = createEmailCaptureHandler({
        db: adapter,
        onSubscribed,
      })

      // Honeypot `website` filled -> 200 OK, zero DB writes, zero hook calls
      const botRes1 = await handler.handleSubscribe(
        new Request('https://listvaro.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'bot@spam.com', website: 'https://spam.example' }),
        }),
      )
      expect(botRes1.status).toBe(200)

      // Honeypot `company_url` filled in form body -> 200 OK, zero DB writes
      const botRes2 = await handler.handleSubscribe(
        new Request('https://listvaro.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'email=bot2@spam.com&company_url=https://bot.example',
        }),
      )
      expect(botRes2.status).toBe(200)
      expect(onSubscribed).not.toHaveBeenCalled()

      const countBefore = sqliteDb
        .prepare('SELECT COUNT(*) AS cnt FROM email_subscribers')
        .get()
      expect(countBefore?.cnt).toBe(0)

      // Valid form-urlencoded submission with UTM params in query string
      const formRes = await handler.handleSubscribe(
        new Request('https://listvaro.com/api/email/subscribe?utm_source=newsletter', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'email=bob%40example.com&source=footer_form&utm_campaign=q4',
        }),
      )
      expect(formRes.status).toBe(200)
      expect(onSubscribed).toHaveBeenCalledTimes(1)

      const row = sqliteDb
        .prepare('SELECT email, source, utm_source, utm_campaign FROM email_subscribers WHERE email = ?')
        .get('bob@example.com')
      expect(row).toEqual({
        email: 'bob@example.com',
        source: 'footer_form',
        utm_source: 'newsletter',
        utm_campaign: 'q4',
      })
    })

    it('handles GET HTML/JSON unsubscribe, validation errors, and routing status codes', async () => {
      const handler = createEmailCaptureHandler({
        db: d1,
        appName: 'Listvaro',
        corsOrigin: '*',
      })

      // Invalid email
      const badEmailRes = await handler.handleSubscribe(
        new Request('https://listvaro.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'bad-email' }),
        }),
      )
      expect(badEmailRes.status).toBe(400)

      // Subscribe first
      await handler.handleSubscribe(
        new Request('https://listvaro.com/api/email/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'carol@example.com' }),
        }),
      )
      const sub = sqliteDb
        .prepare('SELECT unsubscribe_token FROM email_subscribers WHERE email = ?')
        .get('carol@example.com') as { unsubscribe_token: string }

      // GET unsubscribe returns safe HTML confirmation page WITHOUT mutating DB (link-scanner protection!)
      const getHtmlRes = await handler.handleUnsubscribe(
        new Request(
          `https://listvaro.com/api/email/unsubscribe?token=${encodeURIComponent(sub.unsubscribe_token)}`,
          { method: 'GET', headers: { accept: 'text/html' } },
        ),
      )
      expect(getHtmlRes.status).toBe(200)
      expect(getHtmlRes.headers.get('content-type')).toContain('text/html')
      const html = await getHtmlRes.text()
      expect(html).toContain('Confirm Unsubscribe')
      expect(html).toContain('Listvaro')
      const statusAfterGet = sqliteDb
        .prepare('SELECT status FROM email_subscribers WHERE email = ?')
        .get('carol@example.com') as { status: string }
      expect(statusAfterGet.status).toBe('active')

      // POST confirms unsubscribe and mutates DB
      const postConfirmRes = await handler.handleUnsubscribe(
        new Request(
          `https://listvaro.com/api/email/unsubscribe?token=${encodeURIComponent(sub.unsubscribe_token)}`,
          {
            method: 'POST',
            headers: {
              accept: 'text/html',
              'content-type': 'application/x-www-form-urlencoded',
            },
            body: `token=${encodeURIComponent(sub.unsubscribe_token)}`,
          },
        ),
      )
      expect(postConfirmRes.status).toBe(200)
      expect(await postConfirmRes.text()).toContain('You have been unsubscribed')

      // Repeat POST with Accept: application/json -> idempotent alreadyUnsubscribed: true
      const repeatJsonRes = await handler.handleUnsubscribe(
        new Request(
          `https://listvaro.com/api/email/unsubscribe?token=${encodeURIComponent(sub.unsubscribe_token)}`,
          { method: 'POST', headers: { accept: 'application/json' } },
        ),
      )
      expect(repeatJsonRes.status).toBe(200)
      expect(await repeatJsonRes.json()).toEqual({
        ok: true,
        status: 'unsubscribed',
        email: 'carol@example.com',
        alreadyUnsubscribed: true,
      })

      // Missing & unknown tokens
      const missingTok = await handler.handleUnsubscribe(
        new Request('https://listvaro.com/api/email/unsubscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
      )
      expect(missingTok.status).toBe(400)

      const unknownTok = await handler.handleUnsubscribe(
        new Request('https://listvaro.com/api/email/unsubscribe?token=does_not_exist', {
          method: 'POST',
        }),
      )
      expect(unknownTok.status).toBe(404)

      // Route 404, 405, and OPTIONS CORS preflight
      const notFound = await handler.handleRequest(new Request('https://listvaro.com/api/other'))
      expect(notFound.status).toBe(404)

      const wrongMethod = await handler.handleRequest(
        new Request('https://listvaro.com/api/email/subscribe', { method: 'GET' }),
      )
      expect(wrongMethod.status).toBe(405)

      const preflight = await handler.handleRequest(
        new Request('https://listvaro.com/api/email/subscribe', { method: 'OPTIONS' }),
      )
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
    })
  })

  describe('createEmailSender', () => {
    it('supports dry_run without network calls and attaches RFC 8058 headers', async () => {
      const fetchSpy = vi.fn()
      const sender = createEmailSender({
        provider: 'dry_run',
        from: 'AngleCue <hello@anglecue.com>',
        fetchImpl: fetchSpy as unknown as typeof fetch,
      })

      const res = await sender.send({
        to: 'alice@example.com',
        subject: 'Hello',
        html: '<p>Hi</p>',
        text: 'Hi',
        unsubscribeUrl: 'https://anglecue.com/api/email/unsubscribe?token=abc',
      })

      expect(fetchSpy).not.toHaveBeenCalled()
      expect(res.ok).toBe(true)
      expect(res.provider).toBe('dry_run')
      expect(res.status).toBe('dry_run')
      expect(res.messageId).toMatch(/^dry_run_/)
      expect(res.headers['List-Unsubscribe']).toBe(
        '<https://anglecue.com/api/email/unsubscribe?token=abc>',
      )
      expect(res.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
    })

    it('sends via Resend API with Bearer auth, reply_to, RFC 8058 headers, and error handling', async () => {
      const requests: Array<{ url: string; init: RequestInit }> = []
      const fetchMock: typeof fetch = async (input, init = {}) => {
        requests.push({ url: String(input), init })
        if (requests.length === 1) {
          return new Response(JSON.stringify({ id: 're_msg_123' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ message: 'Rate limit exceeded' }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        })
      }

      const sender = createEmailSender({
        provider: 'resend',
        apiKey: 're_test_key',
        from: 'DTCShield <hello@dtcshield.com>',
        replyTo: 'support@dtcshield.com',
        fetchImpl: fetchMock,
      })

      const okRes = await sender.send({
        to: 'Owner@Store.com',
        subject: 'Welcome',
        html: '<p>Welcome</p>',
        text: 'Welcome',
        unsubscribeUrl: 'https://dtcshield.com/api/email/unsubscribe?token=tok1',
        idempotencyKey: 'day0:sub_1',
        tags: { step: 'day0' },
      })

      expect(okRes.ok).toBe(true)
      expect(okRes.status).toBe('sent')
      expect(okRes.messageId).toBe('re_msg_123')
      expect(requests[0].url).toBe('https://api.resend.com/emails')
      const reqHeaders = requests[0].init.headers as Record<string, string>
      expect(reqHeaders.authorization).toBe('Bearer re_test_key')
      expect(reqHeaders['idempotency-key']).toBe('day0:sub_1')

      const reqBody = JSON.parse(String(requests[0].init.body)) as Record<string, unknown>
      expect(reqBody.to).toEqual(['owner@store.com'])
      expect(reqBody.reply_to).toBe('support@dtcshield.com')
      expect(reqBody.headers).toEqual({
        'List-Unsubscribe': '<https://dtcshield.com/api/email/unsubscribe?token=tok1>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      })
      expect(reqBody.tags).toEqual([{ name: 'step', value: 'day0' }])

      const errRes = await sender.send({
        to: 'owner@store.com',
        subject: 'Welcome',
        html: '<p>Welcome</p>',
      })
      expect(errRes.ok).toBe(false)
      expect(errRes.status).toBe('failed')
      expect(errRes.httpStatus).toBe(429)
      expect(errRes.error).toBe('Rate limit exceeded')
    })

    it('sends via webhook provider and validates required config', async () => {
      expect(() =>
        createEmailSender({ provider: 'resend', from: 'a@example.com' }),
      ).toThrow(/apiKey/)
      expect(() =>
        createEmailSender({ provider: 'webhook', from: 'a@example.com' }),
      ).toThrow(/webhookUrl/)

      let capturedBody: Record<string, unknown> | null = null
      let capturedAuth: string | undefined
      const fetchMock: typeof fetch = async (_input, init = {}) => {
        capturedAuth = (init.headers as Record<string, string>).authorization
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>
        return new Response(JSON.stringify({ messageId: 'wh_999' }), { status: 202 })
      }

      const sender = createEmailSender({
        provider: 'webhook',
        webhookUrl: 'https://hooks.example.com/email',
        apiKey: 'wh_secret',
        from: 'NTS <hello@nametracingsheets.com>',
        fetchImpl: fetchMock,
      })

      const res = await sender.send({
        to: 'teacher@school.edu',
        subject: 'Your worksheet is ready',
        html: '<p>Ready</p>',
        text: 'Ready',
        unsubscribeUrl: 'https://nametracingsheets.com/api/email/unsubscribe?token=t9',
      })

      expect(res.ok).toBe(true)
      expect(res.provider).toBe('webhook')
      expect(res.messageId).toBe('wh_999')
      expect(capturedAuth).toBe('Bearer wh_secret')
      expect(capturedBody?.headers).toEqual({
        'List-Unsubscribe': '<https://nametracingsheets.com/api/email/unsubscribe?token=t9>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      })
    })
  })

  describe('buildLifecycleEmailTemplate', () => {
    const kinds: LifecycleEmailKind[] = [
      'welcome',
      'activation_nudge',
      'export_delivery',
      'winback',
    ]

    it.each(kinds)('renders %s template with standardized UTM parameters and unsubscribe links', (kind) => {
      const tpl = buildLifecycleEmailTemplate({
        kind,
        appName: 'Listvaro',
        baseUrl: 'https://listvaro.com',
        ctaUrl: '/compare?preset=emails',
        unsubscribeUrl: 'https://listvaro.com/api/email/unsubscribe?token=abc123',
        recipientName: 'Jordan',
        customNote: 'Tip: Try deduplicating <script>alert(1)</script> lists.',
      })

      expect(tpl.subject).toContain('Listvaro')

      const parsedUrl = new URL(tpl.trackedUrl)
      expect(parsedUrl.origin).toBe('https://listvaro.com')
      expect(parsedUrl.pathname).toBe('/compare')
      expect(parsedUrl.searchParams.get('preset')).toBe('emails')
      expect(parsedUrl.searchParams.get('utm_source')).toBe('email')
      expect(parsedUrl.searchParams.get('utm_medium')).toBe('lifecycle')
      expect(parsedUrl.searchParams.get('utm_campaign')).toBe(`lifecycle_${kind}`)

      // HTML contains escaped note, greeting, tracked URL, and unsubscribe link
      expect(tpl.html).toContain('Hi Jordan,')
      expect(tpl.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(tpl.html).not.toContain('<script>')
      expect(tpl.html).toContain('https://listvaro.com/api/email/unsubscribe?token=abc123')
      expect(tpl.html).toContain('utm_source=email')

      // Text contains tracked URL and unsubscribe link
      expect(tpl.text).toContain('Hi Jordan,')
      expect(tpl.text).toContain(tpl.trackedUrl)
      expect(tpl.text).toContain('Unsubscribe: https://listvaro.com/api/email/unsubscribe?token=abc123')
    })

    it('supports custom campaign and CTA label', () => {
      const tpl = buildLifecycleEmailTemplate({
        kind: 'welcome',
        appName: 'AngleCue',
        baseUrl: 'https://anglecue.com',
        unsubscribeUrl: 'https://anglecue.com/api/email/unsubscribe?token=t1',
        campaign: 'spring_launch',
        ctaLabel: 'Analyze my first Reel',
      })

      const u = new URL(tpl.trackedUrl)
      expect(u.searchParams.get('utm_campaign')).toBe('spring_launch')
      expect(tpl.html).toContain('Analyze my first Reel')
      expect(tpl.text).toContain('Analyze my first Reel')
    })
  })

  describe('runLifecycleDripBatch', () => {
    const insertSubscriber = (opts: {
      id: string
      email: string
      status?: 'active' | 'unsubscribed' | 'bounced'
      token: string
      subscribedAt: string
      metadata?: Record<string, unknown>
    }) => {
      sqliteDb
        .prepare(
          `INSERT INTO email_subscribers (
            id, email, status, source, unsubscribe_token, metadata_json, subscribed_at, unsubscribed_at, updated_at
          ) VALUES (?, ?, ?, 'web', ?, ?, ?, ?, ?)`,
        )
        .run(
          opts.id,
          opts.email,
          opts.status ?? 'active',
          opts.token,
          JSON.stringify(opts.metadata ?? {}),
          opts.subscribedAt,
          opts.status === 'unsubscribed' ? opts.subscribedAt : null,
          opts.subscribedAt,
        )
    }

    it('supports dryRun preview, idempotent single-send execution, multi-step sequences, and age filtering', async () => {
      insertSubscriber({
        id: 'sub_1',
        email: 'alice@example.com',
        token: 'tok_alice',
        subscribedAt: '2026-12-20T00:00:00.000Z',
        metadata: { name: 'Alice' },
      })
      insertSubscriber({
        id: 'sub_2',
        email: 'bob@example.com',
        token: 'tok_bob',
        subscribedAt: '2026-12-24T09:00:00.000Z', // 1 hour old
      })
      insertSubscriber({
        id: 'sub_unsub',
        email: 'unsub@example.com',
        status: 'unsubscribed',
        token: 'tok_unsub',
        subscribedAt: '2026-12-20T00:00:00.000Z',
      })
      insertSubscriber({
        id: 'sub_bounced',
        email: 'bounced@example.com',
        status: 'bounced',
        token: 'tok_bounced',
        subscribedAt: '2026-12-20T00:00:00.000Z',
      })

      const sentPayloads: Array<{ to: string; subject: string; headers: Record<string, string> }> = []
      const sender = createEmailSender({
        provider: 'resend',
        apiKey: 're_test',
        from: 'AngleCue <hello@anglecue.com>',
        fetchImpl: async (_url, init = {}) => {
          const body = JSON.parse(String(init.body)) as {
            to: string[]
            subject: string
            headers: Record<string, string>
          }
          sentPayloads.push({
            to: body.to[0],
            subject: body.subject,
            headers: body.headers,
          })
          return new Response(JSON.stringify({ id: `re_${sentPayloads.length}` }), { status: 200 })
        },
      })

      const fixedNow = () => new Date('2026-12-24T10:00:00.000Z')

      // 1. Dry run previews only active subscribers (2) without sending or writing email_sends
      const preview = await runLifecycleDripBatch({
        db: d1,
        sender,
        step: 'day0_welcome',
        kind: 'welcome',
        appName: 'AngleCue',
        baseUrl: 'https://anglecue.com',
        dryRun: true,
        now: fixedNow,
      })

      expect(preview.dryRun).toBe(true)
      expect(preview.eligibleCount).toBe(2)
      expect(preview.previewCount).toBe(2)
      expect(preview.sentCount).toBe(0)
      expect(sentPayloads).toHaveLength(0)
      expect(preview.items.map((i) => i.email)).toEqual(['alice@example.com', 'bob@example.com'])
      expect(preview.items[0].unsubscribeUrl).toBe(
        'https://anglecue.com/api/email/unsubscribe?token=tok_alice',
      )

      const sendsAfterDryRun = sqliteDb.prepare('SELECT COUNT(*) AS cnt FROM email_sends').get()
      expect(sendsAfterDryRun?.cnt).toBe(0)

      // 2. Real run sends to both active subscribers and records rows in email_sends
      const run1 = await runLifecycleDripBatch({
        db: d1,
        sender,
        step: 'day0_welcome',
        kind: 'welcome',
        appName: 'AngleCue',
        baseUrl: 'https://anglecue.com',
        now: fixedNow,
      })

      expect(run1.dryRun).toBe(false)
      expect(run1.eligibleCount).toBe(2)
      expect(run1.sentCount).toBe(2)
      expect(run1.failedCount).toBe(0)
      expect(sentPayloads).toHaveLength(2)
      expect(sentPayloads[0].headers['List-Unsubscribe']).toBe(
        '<https://anglecue.com/api/email/unsubscribe?token=tok_alice>',
      )
      expect(sentPayloads[0].headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')

      // 3. Idempotent re-run of same step sends 0 emails (never double-emails)
      const run2 = await runLifecycleDripBatch({
        db: d1,
        sender,
        step: 'day0_welcome',
        kind: 'welcome',
        appName: 'AngleCue',
        baseUrl: 'https://anglecue.com',
        now: fixedNow,
      })

      expect(run2.eligibleCount).toBe(0)
      expect(run2.processedCount).toBe(0)
      expect(run2.sentCount).toBe(0)
      expect(sentPayloads).toHaveLength(2)

      // 4. Next step with minAgeHours: 48 only selects Alice (4 days old), skips Bob (1 hour old)
      const step2 = await runLifecycleDripBatch({
        db: d1,
        sender,
        step: 'day2_activation',
        kind: 'activation_nudge',
        appName: 'AngleCue',
        baseUrl: 'https://anglecue.com',
        minAgeHours: 48,
        now: fixedNow,
      })

      expect(step2.eligibleCount).toBe(1)
      expect(step2.sentCount).toBe(1)
      expect(step2.items[0].email).toBe('alice@example.com')
      expect(sentPayloads).toHaveLength(3)
    })

    it('records failed sends in email_sends with error details', async () => {
      insertSubscriber({
        id: 'sub_fail',
        email: 'fail@example.com',
        token: 'tok_fail',
        subscribedAt: '2026-12-20T00:00:00.000Z',
      })

      const failingSender = createEmailSender({
        provider: 'webhook',
        webhookUrl: 'https://hooks.example.com/email',
        from: 'AngleCue <hello@anglecue.com>',
        fetchImpl: async () => new Response('upstream unavailable', { status: 503 }),
      })

      const res = await runLifecycleDripBatch({
        db: d1,
        sender: failingSender,
        step: 'day7_winback',
        kind: 'winback',
        appName: 'AngleCue',
        baseUrl: 'https://anglecue.com',
        retryBaseDelayMs: 0,
      })

      expect(res.eligibleCount).toBe(1)
      expect(res.sentCount).toBe(0)
      expect(res.failedCount).toBe(1)
      expect(res.items[0].status).toBe('failed')
      expect(res.items[0].error).toBe('upstream unavailable')

      const sendRow = sqliteDb
        .prepare('SELECT status, error, provider FROM email_sends WHERE subscriber_id = ?')
        .get('sub_fail')
      expect(sendRow).toEqual({
        status: 'failed',
        error: 'upstream unavailable',
        provider: 'webhook',
      })
    })
  })

  // C03 — one campaign identity across text, HTML, tracked URL, preview and submitted payload
  describe('lifecycle campaign attribution parity (C03)', () => {
    const kinds: LifecycleEmailKind[] = ['welcome', 'activation_nudge', 'export_delivery', 'winback']
    const campaigns = (s: string) => Array.from(s.matchAll(/utm_campaign=([A-Za-z0-9_-]+)/g)).map((m) => m[1])

    it.each(kinds)('%s: text, HTML and trackedUrl carry the same utm_campaign; drip preview matches what is sent', async (kind) => {
      const tpl = buildLifecycleEmailTemplate({
        kind,
        appName: 'Demo',
        baseUrl: 'https://demo.example.com',
        unsubscribeUrl: 'https://demo.example.com/api/email/unsubscribe?token=t',
        campaign: 'demo-release',
      })
      expect(new URL(tpl.trackedUrl).searchParams.get('utm_campaign')).toBe('demo-release')
      expect(new Set(campaigns(tpl.text))).toEqual(new Set(['demo-release']))
      expect(new Set(campaigns(tpl.html))).toEqual(new Set(['demo-release']))

      sqliteDb
        .prepare(
          `INSERT INTO email_subscribers (id, email, status, source, unsubscribe_token, metadata_json, subscribed_at, updated_at)
           VALUES ('sub_c03', 'a@example.invalid', 'active', 'web', 'tok_c03', '{}', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
        )
        .run()
      const sent: Array<{ subject: string; html: string; text?: string }> = []
      const stub = { provider: 'dry_run' as const, send: async (m: { subject: string; html: string; text?: string }) => {
        sent.push(m)
        return { ok: true, provider: 'dry_run' as const, status: 'dry_run' as const, messageId: 'stub', headers: {} }
      } }
      const opts = { db: d1, sender: stub as never, step: `c03_${kind}`, kind, appName: 'Demo', baseUrl: 'https://demo.example.com', campaign: 'demo-release' }
      const preview = await runLifecycleDripBatch({ ...opts, dryRun: true })
      expect(sent).toHaveLength(0)
      const real = await runLifecycleDripBatch(opts)
      expect(sent).toHaveLength(1)
      expect(real.items[0].subject).toBe(preview.items[0].subject)
      expect(real.items[0].trackedUrl).toBe(preview.items[0].trackedUrl)
      expect(real.items[0].campaign).toBe('demo-release')
      expect(preview.items[0].campaign).toBe('demo-release')
      expect(preview.items[0].text).toBe(sent[0].text)
      expect(preview.items[0].html).toBe(sent[0].html)
      expect(new Set(campaigns(sent[0].html))).toEqual(new Set(['demo-release']))
      expect(new Set(campaigns(sent[0].text ?? ''))).toEqual(new Set(['demo-release']))
      expect(sent[0].text).toContain(preview.items[0].trackedUrl)
    })

    it('deduplicates repeated recipients and rejects invalid addresses with zero provider requests', async () => {
      const fetchCalls: string[] = []
      const sender = createEmailSender({
        provider: 'resend',
        apiKey: 're_stub',
        from: 'hello@demo.example.com',
        fetchImpl: async (url, init = {}) => {
          fetchCalls.push(String(init.body ?? ''))
          return new Response(JSON.stringify({ id: `stub_${fetchCalls.length}` }), { status: 200 })
        },
      })

      const invalid = await sender.send({
        to: ['a@example.invalid', 'not-an-email'],
        subject: 'Demo',
        html: '<p>Demo</p>',
      })
      expect(invalid.ok).toBe(false)
      expect(fetchCalls).toHaveLength(0)

      const dedup = await sender.send({
        to: ['a@example.invalid', 'A@Example.invalid'],
        subject: 'Demo',
        html: '<p>Demo</p>',
      })
      expect(dedup.ok).toBe(true)
      expect(fetchCalls).toHaveLength(1)
      expect((JSON.parse(fetchCalls[0]) as { to: string[] }).to).toEqual(['a@example.invalid'])
    })
  })

  describe('P0-5 email header safety, strict CR/LF/NUL validation & TS backwards compatibility', () => {
    it('rejects CR, LF, and NUL characters in isValidEmail before trimming', () => {
      expect(isValidEmail('alice@example.com\n')).toBe(false)
      expect(isValidEmail('alice@example.com\r\n')).toBe(false)
      expect(isValidEmail('\ralice@example.com')).toBe(false)
      expect(isValidEmail('alice@example.com\0')).toBe(false)
      expect(isValidEmail('alice\0@example.com')).toBe(false)
    })

    it('rejects CR/LF/NUL in createEmailSender().send() override from, replyTo, and subject before making any HTTP call', async () => {
      const fetchSpy = vi.fn()
      const sender = createEmailSender({
        provider: 'resend',
        apiKey: 're_stub',
        from: 'hello@demo.example.com',
        fetchImpl: fetchSpy as unknown as typeof fetch,
      })

      await expect(
        sender.send({
          to: 'alice@example.com',
          from: 'Sender <a@example.com>\r\nBcc: evil@example.com',
          subject: 'Hi',
          html: '<p>Hi</p>',
        }),
      ).rejects.toThrow(/from|CR\/LF/i)

      await expect(
        sender.send({
          to: 'alice@example.com',
          replyTo: 'reply@example.com\nX-Injected: 1',
          subject: 'Hi',
          html: '<p>Hi</p>',
        }),
      ).rejects.toThrow(/replyTo|CR\/LF/i)

      await expect(
        sender.send({
          to: 'alice@example.com',
          subject: 'Hello\r\nBcc: evil@example.com',
          html: '<p>Hi</p>',
        }),
      ).rejects.toThrow(/subject|CR\/LF/i)

      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it('keeps LifecycleEmailTemplateOutput.campaign optional for backwards-compatible custom renderTemplate callers', async () => {
      sqliteDb
        .prepare(
          `INSERT INTO email_subscribers (id, email, status, source, unsubscribe_token, metadata_json, subscribed_at, updated_at)
           VALUES ('sub_compat', 'compat@example.invalid', 'active', 'web', 'tok_compat', '{}', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
        )
        .run()

      const sender = createEmailSender({
        provider: 'dry_run',
        from: 'hello@demo.example.com',
      })
      const res = await runLifecycleDripBatch({
        db: d1,
        sender,
        step: 'compat_step',
        kind: 'welcome',
        appName: 'Demo',
        baseUrl: 'https://demo.example.com',
        campaign: 'compat-camp',
        dryRun: true,
        // Custom legacy renderer omitting `campaign` must typecheck and default to batch campaign
        renderTemplate: (_sub, unsubUrl) => ({
          subject: 'Custom Subject',
          html: `<p>Custom</p><a href="${unsubUrl}">Unsub</a>`,
          text: `Custom\n${unsubUrl}`,
          trackedUrl: 'https://demo.example.com/?utm_campaign=compat-camp',
        }),
      })
      expect(res.items).toHaveLength(1)
      expect(res.items[0]?.campaign).toBe('compat-camp')
    })
  })
})
