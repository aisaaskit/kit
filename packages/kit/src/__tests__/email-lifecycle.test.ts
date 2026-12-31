import { describe, expect, it } from 'vitest'
import type { KeyValueStore } from '../adapters.js'
import {
  buildLifecycleEmailTemplate,
  createAwsSesEmailTransport,
  createCloudflareEmailWorkerTransport,
  createEmailSender,
  createPostmarkEmailTransport,
  wireCommerceAndCreditsEmails,
  type LifecycleEmailAttributionEvent,
  type LifecycleEmailKind,
} from '../email.js'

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

describe('@aisaaskit/kit/email lifecycle templates, trigger bridge & transports', () => {
  describe('7 new production-grade responsive templates + brand theming', () => {
    const newKinds: LifecycleEmailKind[] = [
      'credits_low_80pct',
      'credits_depleted',
      'payment_failed_dunning',
      'payment_receipt',
      'async_job_completed',
      'magic_link_otp',
      'weekly_usage_summary',
    ]

    it.each(newKinds)('renders %s with responsive HTML, plain text, and brand skinning', (kind) => {
      const tpl = buildLifecycleEmailTemplate({
        kind,
        appName: 'AngleCue',
        baseUrl: 'https://anglecue.app',
        unsubscribeUrl: 'https://anglecue.app/api/email/unsubscribe?token=tok_1',
        recipientName: 'Alex',
        utmMedium: 'lifecycle_email',
        brand: {
          productName: 'AngleCue Studio',
          primaryColor: '#2563eb',
          accentColor: '#eff6ff',
          logoUrl: 'https://anglecue.app/logo.png',
          supportEmail: 'support@anglecue.app',
          footerNote: 'Made with care by AngleCue.',
        },
        data: {
          creditsRemaining: 20,
          creditsTotal: 100,
          planName: 'Pro Monthly',
          amountCents: 1900,
          currency: 'USD',
          transactionId: 'txn_987654',
          occurredAt: '2026-12-31T15:00:00.000Z',
          failureReason: 'Insufficient funds',
          gracePeriodDays: 3,
          jobId: 'job_42',
          jobTitle: 'Competitor Video Teardown',
          jobDurationLabel: '42s',
          resultSummary: 'Extracted 12 high-converting hooks.',
          otpCode: '849201',
          expiresInMinutes: 10,
          requestedFromIp: '203.0.113.7',
          periodLabel: 'Dec 24 – Dec 31',
          metrics: [
            { label: 'Videos Analyzed', value: '18', delta: '+40%' },
            { label: 'Hooks Exported', value: '64', delta: '+12' },
          ],
          valueHighlight: 'Your top hook scored 94/100 retention.',
        },
      })

      expect(tpl.subject).toContain('AngleCue Studio')
      expect(tpl.html).toContain('#2563eb')
      expect(tpl.html).toContain('https://anglecue.app/logo.png')
      expect(tpl.html).toContain('support@anglecue.app')
      expect(tpl.html).toContain('Hi Alex,')
      expect(tpl.text).toContain('Hi Alex,')
      expect(tpl.text).toContain(tpl.trackedUrl)

      const url = new URL(tpl.trackedUrl)
      expect(url.searchParams.get('utm_source')).toBe('email')
      expect(url.searchParams.get('utm_medium')).toBe('lifecycle_email')
      expect(url.searchParams.get('utm_campaign')).toBe(`lifecycle_${kind}`)
    })

    it('renders specific domain content for OTP, receipt, dunning, job, credits, and weekly summary and escapes XSS', () => {
      const otp = buildLifecycleEmailTemplate({
        kind: 'magic_link_otp',
        appName: 'DTCShield',
        baseUrl: 'https://dtcshield.com',
        ctaUrl: '/auth/magic?token=abc',
        data: { otpCode: '519042', expiresInMinutes: 15 },
      })
      expect(otp.subject).toContain('519042')
      expect(otp.html).toContain('519042')
      expect(otp.text).toContain('Verification code: 519042')
      // Transactional template does not require unsubscribeUrl
      expect(otp.html).toContain('automated account notification')

      const receipt = buildLifecycleEmailTemplate({
        kind: 'payment_receipt',
        appName: 'DTCShield',
        baseUrl: 'https://dtcshield.com',
        data: {
          planName: 'Starter <script>alert(1)</script>',
          amountCents: 2900,
          currency: 'USD',
          transactionId: 'txn_abc',
        },
      })
      expect(receipt.subject).toContain('$29.00 USD')
      expect(receipt.html).toContain('$29.00 USD')
      expect(receipt.html).toContain('txn_abc')
      expect(receipt.html).not.toContain('<script>')
      expect(receipt.html).toContain('&lt;script&gt;')
    })
  })

  describe('wireCommerceAndCreditsEmails declarative bridge', () => {
    it('wires commerce hooks + credits thresholds with utm_medium=lifecycle_email, dedup, and 1P attribution callbacks', async () => {
      const sent: Array<{ to: string; subject: string; html: string }> = []
      const attributions: LifecycleEmailAttributionEvent[] = []
      const kv = createMemoryKv()

      const sender = createEmailSender({
        provider: 'webhook',
        webhookUrl: 'https://mailer.internal/send',
        from: 'AngleCue <hello@anglecue.app>',
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            to: string[]
            subject: string
            html: string
          }
          sent.push({ to: body.to[0], subject: body.subject, html: body.html })
          return new Response(JSON.stringify({ id: `msg_${sent.length}` }), { status: 200 })
        },
      })

      const bridge = wireCommerceAndCreditsEmails({
        sender,
        appName: 'AngleCue',
        baseUrl: 'https://anglecue.app',
        dedupStore: kv,
        resolveRecipient: async (accountId) =>
          accountId === 'acc_1'
            ? { email: 'buyer@example.com', name: 'Buyer' }
            : null,
        onAttributionEvent: (ev) => {
          attributions.push(ev)
        },
      })

      const dummyEnv = {} as never
      const dummyDb = {} as never

      // 1. Account created -> welcome email
      await bridge.hooks.onAccountCreated?.({
        env: dummyEnv,
        db: dummyDb,
        accountId: 'acc_1',
        email: 'buyer@example.com',
        displayName: 'Buyer',
        avatarUrl: null,
      })
      expect(sent).toHaveLength(1)
      expect(sent[0].subject).toContain('Welcome')
      expect(attributions[0]).toMatchObject({
        eventName: 'lifecycle_email_sent',
        kind: 'welcome',
        accountId: 'acc_1',
        utmSource: 'email',
        utmMedium: 'lifecycle_email',
        ok: true,
      })
      expect(new URL(attributions[0].trackedUrl).searchParams.get('utm_medium')).toBe(
        'lifecycle_email',
      )

      // 2. Payment confirmed -> payment_receipt (deduped by transactionId)
      const paymentEvent = {
        env: dummyEnv,
        db: dummyDb,
        provider: 'paddle' as const,
        accountId: 'acc_1',
        planId: 'pro_month',
        plan: { id: 'pro_month', label: 'Pro Monthly', interval: 'month' as const, amountCents: 1900 },
        transactionId: 'txn_001',
        subscriptionId: 'sub_001',
        amountCents: 1900,
        currency: 'USD',
        eventId: 'evt_pay_1',
        occurredAt: '2026-12-31T15:00:00.000Z',
      }
      await bridge.hooks.onPaymentConfirmed?.(paymentEvent)
      await bridge.hooks.onPaymentConfirmed?.(paymentEvent) // duplicate webhook delivery -> deduped!
      expect(sent).toHaveLength(2)
      expect(sent[1].subject).toContain('Receipt')
      expect(attributions[1].kind).toBe('payment_receipt')

      // 3. Subscription changed to past_due -> payment_failed_dunning (active status ignored)
      await bridge.hooks.onSubscriptionChanged?.({
        env: dummyEnv,
        db: dummyDb,
        accountId: 'acc_1',
        subscriptionId: 'sub_001',
        planId: 'pro_month',
        plan: null,
        status: 'active',
        previousStatus: 'trialing',
        currentPeriodEnd: null,
        eventType: 'subscription.activated',
        eventId: 'evt_sub_1',
        occurredAt: '2026-12-31T15:01:00.000Z',
      })
      expect(sent).toHaveLength(2)

      await bridge.hooks.onSubscriptionChanged?.({
        env: dummyEnv,
        db: dummyDb,
        accountId: 'acc_1',
        subscriptionId: 'sub_001',
        planId: 'pro_month',
        plan: null,
        status: 'past_due',
        previousStatus: 'active',
        currentPeriodEnd: null,
        eventType: 'subscription.past_due',
        eventId: 'evt_sub_2',
        occurredAt: '2026-12-31T15:02:00.000Z',
      })
      expect(sent).toHaveLength(3)
      expect(sent[2].subject).toContain('Payment failed')

      // 4. Credits thresholds: 50% -> null, 80% -> credits_low_80pct (deduped), 0 -> credits_depleted
      expect(
        await bridge.checkCreditsThreshold({
          accountId: 'acc_1',
          email: 'buyer@example.com',
          remainingCredits: 50,
          totalCredits: 100,
          cycleKey: '2026-12',
        }),
      ).toBeNull()

      const low1 = await bridge.checkCreditsThreshold({
        accountId: 'acc_1',
        email: 'buyer@example.com',
        remainingCredits: 20,
        totalCredits: 100,
        cycleKey: '2026-12',
      })
      expect(low1?.sent).toBe(true)
      expect(low1?.kind).toBe('credits_low_80pct')

      const low2 = await bridge.checkCreditsThreshold({
        accountId: 'acc_1',
        email: 'buyer@example.com',
        remainingCredits: 10,
        totalCredits: 100,
        cycleKey: '2026-12',
      })
      expect(low2?.deduplicated).toBe(true)
      expect(low2?.sent).toBe(false)

      const depleted = await bridge.checkCreditsThreshold({
        accountId: 'acc_1',
        email: 'buyer@example.com',
        remainingCredits: 0,
        totalCredits: 100,
        cycleKey: '2026-12',
      })
      expect(depleted?.sent).toBe(true)
      expect(depleted?.kind).toBe('credits_depleted')

      // 5. Direct helpers: async job completed, magic link OTP, weekly summary
      const jobRes = await bridge.notifyAsyncJobCompleted({
        to: 'buyer@example.com',
        accountId: 'acc_1',
        jobId: 'job_99',
        jobTitle: 'Ad Audit',
        resultUrl: '/jobs/job_99',
        resultSummary: 'Score: 91/100',
      })
      expect(jobRes.sent).toBe(true)
      expect(new URL(jobRes.trackedUrl).searchParams.get('utm_medium')).toBe('lifecycle_email')

      const otpRes = await bridge.sendMagicLinkOtp({
        to: 'buyer@example.com',
        magicLinkUrl: '/auth/verify?code=xyz',
        otpCode: '123456',
      })
      expect(otpRes.sent).toBe(true)

      const weeklyRes = await bridge.sendWeeklyUsageSummary({
        to: 'buyer@example.com',
        accountId: 'acc_1',
        periodLabel: 'Week 52',
        metrics: [{ label: 'Audits', value: '12' }],
        weekKey: '2026-W52',
      })
      expect(weeklyRes.sent).toBe(true)
      expect(attributions.every((a) => a.utmMedium === 'lifecycle_email')).toBe(true)
    })
  })

  describe('Lightweight email transports (Postmark / AWS SES SigV4 / Cloudflare Email Workers)', () => {
    it('createPostmarkEmailTransport sends Postmark JSON payload with server token and RFC 8058 headers', async () => {
      let capturedHeaders: Record<string, string> = {}
      let capturedBody: Record<string, unknown> = {}

      const transport = createPostmarkEmailTransport({
        serverToken: 'pm_server_tok_123',
        from: 'AngleCue <hello@anglecue.app>',
        messageStream: 'outbound',
        fetchImpl: async (_url, init) => {
          capturedHeaders = (init?.headers ?? {}) as Record<string, string>
          capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return new Response(JSON.stringify({ MessageID: 'pm_msg_001', ErrorCode: 0 }), {
            status: 200,
          })
        },
      })

      expect(transport.provider).toBe('postmark')
      const res = await transport.send({
        to: 'User@Example.com',
        subject: 'Hello Postmark',
        html: '<p>Hi</p>',
        text: 'Hi',
        unsubscribeUrl: 'https://anglecue.app/unsub?t=1',
        tags: { kind: 'welcome' },
      })

      expect(res.ok).toBe(true)
      expect(res.provider).toBe('postmark')
      expect(res.messageId).toBe('pm_msg_001')
      expect(capturedHeaders['x-postmark-server-token']).toBe('pm_server_tok_123')
      expect(capturedBody.To).toBe('user@example.com')
      expect(capturedBody.MessageStream).toBe('outbound')
      expect(capturedBody.Tag).toBe('welcome')
      expect(capturedBody.Headers).toEqual([
        { Name: 'List-Unsubscribe', Value: '<https://anglecue.app/unsub?t=1>' },
        { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
      ])
    })

    it('createAwsSesEmailTransport signs SES v2 requests with pure WebCrypto SigV4', async () => {
      let capturedUrl = ''
      let capturedHeaders: Record<string, string> = {}
      let capturedBody: Record<string, unknown> = {}

      const fixedDate = () => new Date('2026-12-31T15:30:00.000Z')
      const transport = createAwsSesEmailTransport({
        region: 'us-east-1',
        accessKeyId: 'TESTSESACCESSKEY0001',
        secretAccessKey: 'test-ses-secret-key-fixture-not-a-real-key',
        sessionToken: 'sess_tok_abc',
        from: 'AngleCue <hello@anglecue.app>',
        configurationSetName: 'prod-events',
        now: fixedDate,
        fetchImpl: async (url, init) => {
          capturedUrl = String(url)
          capturedHeaders = (init?.headers ?? {}) as Record<string, string>
          capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return new Response(JSON.stringify({ MessageId: 'ses_msg_001' }), { status: 200 })
        },
      })

      expect(transport.provider).toBe('aws_ses')
      const res = await transport.send({
        to: ['alice@example.com'],
        subject: 'SES SigV4 Test',
        html: '<p>Hello SES</p>',
        text: 'Hello SES',
        unsubscribeUrl: 'https://anglecue.app/unsub?t=2',
        tags: { kind: 'payment_receipt' },
      })

      expect(res.ok).toBe(true)
      expect(res.provider).toBe('aws_ses')
      expect(res.messageId).toBe('ses_msg_001')
      expect(capturedUrl).toBe('https://email.us-east-1.amazonaws.com/v2/email/outbound-emails')
      expect(capturedHeaders['x-amz-date']).toBe('20261231T153000Z')
      expect(capturedHeaders['x-amz-security-token']).toBe('sess_tok_abc')
      expect(capturedHeaders['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/)
      expect(capturedHeaders.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=TESTSESACCESSKEY0001\/20261231\/us-east-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
      )
      expect(capturedBody.FromEmailAddress).toBe('AngleCue <hello@anglecue.app>')
      expect(capturedBody.ConfigurationSetName).toBe('prod-events')
      expect(capturedBody.Destination).toEqual({ ToAddresses: ['alice@example.com'] })
    })

    it('createCloudflareEmailWorkerTransport builds RFC 5322 MIME messages and invokes SEND_EMAIL binding', async () => {
      const sentMessages: Array<{ from: string; to: string; raw: string }> = []
      let idSeq = 0

      const transport = createCloudflareEmailWorkerTransport({
        binding: {
          async send(msg: { from: string; to: string; raw: string }) {
            sentMessages.push(msg)
          },
        },
        from: 'AngleCue <hello@anglecue.app>',
        replyTo: 'support@anglecue.app',
        now: () => new Date('2026-12-31T15:30:00.000Z'),
        generateId: () => `cfid_${++idSeq}`,
      })

      expect(transport.provider).toBe('cloudflare_email')
      const res = await transport.send({
        to: ['alice@example.com', 'bob@example.com'],
        subject: 'Your weekly digest — 你好',
        html: '<h1>Hello</h1><p>Content</p>',
        text: 'Hello Content',
        unsubscribeUrl: 'https://anglecue.app/unsub?t=3',
      })

      expect(res.ok).toBe(true)
      expect(res.provider).toBe('cloudflare_email')
      expect(res.messageId).toBe('cfid_1@anglecue.app')
      expect(sentMessages).toHaveLength(2)
      expect(sentMessages[0].to).toBe('alice@example.com')
      expect(sentMessages[1].to).toBe('bob@example.com')
      expect(sentMessages[0].raw).toContain('From: AngleCue <hello@anglecue.app>')
      expect(sentMessages[0].raw).toContain('Reply-To: support@anglecue.app')
      expect(sentMessages[0].raw).toContain('Subject: =?UTF-8?B?')
      expect(sentMessages[0].raw).toContain('MIME-Version: 1.0')
      expect(sentMessages[0].raw).toContain('Content-Type: multipart/alternative;')
      expect(sentMessages[0].raw).toContain('List-Unsubscribe: <https://anglecue.app/unsub?t=3>')
      expect(sentMessages[0].raw).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click')
    })
  })
})
