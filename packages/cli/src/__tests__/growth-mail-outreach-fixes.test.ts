import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  decodeHtmlEntitiesBasic,
  encodeHeaderSubject,
  extractMessageBody,
  formatMailAddressHeaderForMime,
  gmailGetThread,
  gmailListMessages,
  gmailSendMessage,
  resolveGmailToken,
  sanitizeHeaderValue,
  validateMailAddressHeader,
} from '../services/growth/mail.js'
import {
  classifyThreadMessages,
  detectWranglerD1Database,
  extractBareEmailAddress,
  extractOutreachTargetsFromSeoPayload,
  parseRecipientList,
  parseWranglerD1JsonOutput,
  readOutreachLedger,
  withFileLock,
  writeOutreachLedger,
  type OutreachLedger,
} from '../services/growth/email-growth.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const CONSOLE_URL = 'https://console.test.aisaaskit.app'
const CONSOLE_TOKEN = 'tok_test_console_999'

function b64url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function decodeB64url(raw: string): string {
  const norm = raw.replace(/-/g, '+').replace(/_/g, '/')
  const pad = norm + '='.repeat((4 - (norm.length % 4)) % 4)
  return Buffer.from(pad, 'base64').toString('utf8')
}

function decodeRfc2047(encoded: string): string {
  const unfolded = encoded.replace(/\r\n[ \t]/g, '')
  return unfolded.replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g, (_, b64: string) =>
    Buffer.from(b64, 'base64').toString('utf8'),
  )
}

const savedEnv: Record<string, string | undefined> = {}
function setTempEnv(key: string, val: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key]
  if (val === undefined) delete process.env[key]
  else process.env[key] = val
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
    delete savedEnv[key]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('mail.ts hardening: Vault short-lived token, MIME/RFC 2047, robustness & retries', () => {
  it('prefers POST /v1/control/credentials/gmail/access-token without touching /resolve or Google OAuth', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      if (url === `${CONSOLE_URL}/v1/control/credentials/gmail/access-token`) {
        return new Response(
          JSON.stringify({ ok: true, access_token: 'ya29.short_lived_server_token', expires_in: 300 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('unexpected', { status: 500 })
    })

    const token = await resolveGmailToken({
      url: CONSOLE_URL,
      token: CONSOLE_TOKEN,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    expect(token).toBe('ya29.short_lived_server_token')
    expect(urls).toEqual([`${CONSOLE_URL}/v1/control/credentials/gmail/access-token`])
  })

  it('falls back to /credentials/resolve ONLY on HTTP 404, and propagates 403 without fallback', async () => {
    const urls404: string[] = []
    const fetch404 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      urls404.push(url)
      if (url.endsWith('/credentials/gmail/access-token')) {
        return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 })
      }
      if (url.endsWith('/credentials/resolve')) {
        return new Response(
          JSON.stringify({
            ok: true,
            credentials: {
              gmail_oauth: {
                env_vars: {
                  GMAIL_REFRESH_TOKEN: 'ref_1',
                  GMAIL_CLIENT_ID: 'cid_1',
                  GMAIL_CLIENT_SECRET: 'csec_1',
                },
              },
            },
          }),
          { status: 200 },
        )
      }
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.fallback_token' }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const fallbackTok = await resolveGmailToken({
      url: CONSOLE_URL,
      token: CONSOLE_TOKEN,
      fetchImpl: fetch404 as unknown as typeof fetch,
    })
    expect(fallbackTok).toBe('ya29.fallback_token')
    expect(urls404).toHaveLength(3)

    const urls403: string[] = []
    const fetch403 = vi.fn(async (input: RequestInfo | URL) => {
      urls403.push(String(input))
      return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })
    })

    await expect(
      resolveGmailToken({
        url: CONSOLE_URL,
        token: CONSOLE_TOKEN,
        fetchImpl: fetch403 as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/403|forbidden|permission/i)
    expect(urls403).toHaveLength(1)
  })

  it('encodes long UTF-8/CJK/emoji subjects in <=75-byte RFC 2047 chunks folded with CRLF+space without splitting codepoints', () => {
    const subject = '🚀 超长中文主题测试：用于验证 RFC 2047 分片长度不超过 75 字节且不截断多字节字符与表情符号🎉✨'
    const encoded = encodeHeaderSubject(subject)
    const parts = encoded.split('\r\n ')
    expect(parts.length).toBeGreaterThan(2)
    for (const part of parts) {
      expect(part).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/)
      expect(Buffer.byteLength(part, 'ascii')).toBeLessThanOrEqual(75)
    }
    expect(decodeRfc2047(encoded)).toBe(subject)
    expect(sanitizeHeaderValue('Hello\0\r\nWorld\n')).toBe('Hello World')
  })

  it('supports quoted comma display names, RFC 2047 encodes non-ASCII display names, rejects unquoted specials and blank subject/body', async () => {
    // Quoted comma display name stays a single address
    const validQuoted = validateMailAddressHeader('"Doe, John" <j@x.com>, alice@example.com', 'to')
    expect(validQuoted).toBe('"Doe, John" <j@x.com>, alice@example.com')

    // Non-ASCII display name formatted with RFC 2047
    const validatedUtf8 = validateMailAddressHeader('"张三" <cn@example.com>', 'to')
    const mimeAddr = formatMailAddressHeaderForMime(validatedUtf8)
    expect(mimeAddr).toMatch(/^=\?UTF-8\?B\?.+\?= <cn@example\.com>$/)
    expect(decodeRfc2047(mimeAddr)).toBe('张三 <cn@example.com>')

    // Reject unquoted RFC 5322 special characters
    for (const bad of [
      'Foo; Bar <a@example.com>',
      'Foo (Bar) <a@example.com>',
      'Foo: Bar <a@example.com>',
      'Foo@Bar <a@example.com>',
      'Dr. Smith <a@example.com>',
      '"Unclosed <a@example.com>',
    ]) {
      expect(() => validateMailAddressHeader(bad, 'to')).toThrow()
    }

    // Reject blank subject or blank body via CLI even on --dry-run
    const blankSubj = await runCli([
      'growth', 'mail', 'send', '--env', 'sandbox',
      '--to', 'a@example.com', '--subject', '   ', '--body', 'Hello', '--dry-run', '--json',
    ])
    expect(blankSubj.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(blankSubj.stdout).error.code).toBe('INVALID_SUBJECT')

    const blankBody = await runCli([
      'growth', 'mail', 'draft', '--env', 'sandbox',
      '--to', 'a@example.com', '--subject', 'Hello', '--body', '  \n\t ', '--dry-run', '--json',
    ])
    expect(blankBody.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(blankBody.stdout).error.code).toBe('INVALID_BODY')
  })

  it('sends base64-encoded multipart/alternative MIME with CRLF normalization and custom headers', async () => {
    let sentRaw = ''
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { raw?: string }
      sentRaw = decodeB64url(body.raw ?? '')
      return new Response(JSON.stringify({ id: 'm1', threadId: 't1', labelIds: ['SENT'] }), { status: 200 })
    })

    await gmailSendMessage(
      'ya29.tok',
      {
        to: '"Doe, John" <j@x.com>',
        subject: 'Hello 中文',
        body: 'Line 1\nLine 2',
        htmlBody: '<p>Line 1</p>\n<p>Line 2</p>',
        headers: {
          'List-Unsubscribe': '<https://app.example.com/api/email/unsubscribe>',
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    )

    expect(sentRaw).toContain('To: "Doe, John" <j@x.com>\r\n')
    expect(sentRaw).toContain('List-Unsubscribe: <https://app.example.com/api/email/unsubscribe>\r\n')
    expect(sentRaw).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n')
    expect(sentRaw).toContain('Content-Type: multipart/alternative; boundary="')
    expect(sentRaw).toContain('Content-Transfer-Encoding: base64\r\n')
    expect(sentRaw).toContain(Buffer.from('Line 1\r\nLine 2', 'utf8').toString('base64'))
    expect(sentRaw).toContain(Buffer.from('<p>Line 1</p>\r\n<p>Line 2</p>', 'utf8').toString('base64'))

    // Reject injected header value
    await expect(
      gmailSendMessage(
        'ya29.tok',
        {
          to: 'j@x.com',
          subject: 'Hi',
          body: 'Body',
          headers: { 'X-Test': 'ok\r\nBcc: evil@example.com' },
        },
        { fetchImpl: fetchMock as unknown as typeof fetch },
      ),
    ).rejects.toThrow(/CR\/LF\/NUL/i)
  })

  it('guards HTML entity decoding against out-of-range code points, supports hex entities, and excludes attachment parts from body', () => {
    expect(decodeHtmlEntitiesBasic('&#x1F680; &#x27; &#65; &#999999999; &#x110000;')).toBe("🚀 ' A  ")

    const body = extractMessageBody({
      mimeType: 'multipart/mixed',
      parts: [
        {
          mimeType: 'text/plain',
          body: { data: b64url('Real message body') },
        },
        {
          mimeType: 'text/plain',
          filename: 'secret.txt',
          headers: [{ name: 'Content-Disposition', value: 'attachment; filename="secret.txt"' }],
          body: { data: b64url('ATTACHMENT CONTENT MUST BE EXCLUDED') },
        },
      ],
    })
    expect(body).toBe('Real message body')
  })

  it('lists messages with bounded concurrency, skips 404 deleted messages, retries 429/5xx, and fetches bounce/auto-reply thread headers', async () => {
    let active = 0
    let maxActive = 0
    let listAttempts = 0

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      expect(init?.signal).toBeInstanceOf(AbortSignal)

      if (url.includes('/messages?')) {
        listAttempts += 1
        if (listAttempts === 1) {
          return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
            status: 429,
            headers: { 'retry-after': '0' },
          })
        }
        if (listAttempts === 2) {
          return new Response(JSON.stringify({ error: { message: 'backend 503' } }), { status: 503 })
        }
        return new Response(
          JSON.stringify({
            messages: [
              { id: 'm1', threadId: 't1' },
              { id: 'm_deleted', threadId: 't2' },
              { id: 'm3', threadId: 't3' },
              { id: 'm4', threadId: 't4' },
            ],
          }),
          { status: 200 },
        )
      }

      if (url.includes('/messages/m_deleted')) {
        return new Response(JSON.stringify({ error: { message: 'Not Found' } }), { status: 404 })
      }

      if (url.includes('/messages/m')) {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 15))
        active -= 1
        const id = /\/messages\/([^?]+)/.exec(url)![1]!
        return new Response(
          JSON.stringify({
            id,
            threadId: `t_${id}`,
            snippet: `Snippet ${id}`,
            labelIds: ['INBOX'],
            payload: { headers: [{ name: 'Subject', value: `Subj ${id}` }] },
          }),
          { status: 200 },
        )
      }

      if (url.includes('/threads/thr_bounce')) {
        expect(url).toContain('metadataHeaders=Auto-Submitted')
        expect(url).toContain('metadataHeaders=Precedence')
        expect(url).toContain('metadataHeaders=Return-Path')
        return new Response(
          JSON.stringify({
            id: 'thr_bounce',
            historyId: '1',
            messages: [
              {
                id: 'mb1',
                threadId: 'thr_bounce',
                labelIds: ['INBOX'],
                payload: {
                  headers: [
                    { name: 'From', value: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>' },
                    { name: 'Return-Path', value: '<>' },
                    { name: 'Auto-Submitted', value: 'auto-replied' },
                    { name: 'Precedence', value: 'bulk' },
                    { name: 'Subject', value: 'Delivery Status Notification (Failure)' },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }

      return new Response('not found', { status: 404 })
    })

    const listed = await gmailListMessages('ya29.tok', {
      limit: 10,
      concurrency: 2,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(listAttempts).toBe(3)
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(listed.map((m) => m.id)).toEqual(['m1', 'm3', 'm4'])

    const thr = await gmailGetThread('ya29.tok', 'thr_bounce', {
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(thr.messages[0]?.auto_submitted).toBe('auto-replied')
    expect(thr.messages[0]?.precedence).toBe('bulk')
    expect(thr.messages[0]?.return_path).toBe('<>')
  })
})

describe('email-growth.ts & outreach-ledger.ts hardening', () => {
  it('extracts outreach targets from canonical Console /seo geo_intelligence & geo_sweep fields, excludes own domain, and marks emails guessed/unverified', () => {
    const targets = extractOutreachTargetsFromSeoPayload(
      {
        domain: 'mytool.com',
        openseo: {
          geo_intelligence: {
            top_sources: [
              { domain: 'g2.com', citations: 12 },
              { domain: 'mytool.com', citations: 99 },
              { domain: 'blog.mytool.com', citations: 20 },
            ],
            competitors: [{ domain: 'rivaltool.io', citations: 5 }],
          },
        },
        geo_sweep: {
          top_competitor_domains: [{ domain: 'saashub.com', count: 8 }],
          top_cited_urls: ['https://reviewblog.org/best-tools'],
        },
      },
      {
        projectId: 'mytool',
        siteUrl: 'https://mytool.com',
        ownDomain: 'mytool.com',
        campaign: 'geo-q1',
        limit: 10,
      },
    )

    const domains = targets.map((t) => t.domain)
    expect(domains).toContain('g2.com')
    expect(domains).toContain('rivaltool.io')
    expect(domains).toContain('saashub.com')
    expect(domains).toContain('reviewblog.org')
    expect(domains).not.toContain('mytool.com')
    expect(domains).not.toContain('blog.mytool.com')
    for (const t of targets) {
      expect(t.email_confidence).toBe('guessed')
      expect(t.verified).toBe(false)
    }
  })

  it('backs up and throws on corrupted ledger JSON (never wipes history) and serializes concurrent writes via file lock', async () => {
    const dir = makeTempDir('aisaas-ledger-corrupt-')
    const ledgerPath = join(dir, '.aisaas', 'outreach-ledger.json')
    mkdirSync(join(dir, '.aisaas'), { recursive: true })
    writeFileSync(ledgerPath, '{corrupted json!!!', 'utf8')

    expect(() => readOutreachLedger(ledgerPath)).toThrow(/corrupted JSON/i)
    // Original file untouched + backup created
    expect(readFileSync(ledgerPath, 'utf8')).toBe('{corrupted json!!!')
    const backups = readdirSync(join(dir, '.aisaas')).filter((f) => f.includes('.corrupt.'))
    expect(backups.length).toBeGreaterThanOrEqual(1)

    // File lock serializes concurrent updates without losing entries
    const cleanPath = join(dir, '.aisaas', 'clean-ledger.json')
    writeOutreachLedger(cleanPath, { version: 1, entries: [], campaign_sends: [] })
    await Promise.all(
      [1, 2, 3, 4].map((n) =>
        withFileLock(cleanPath, async () => {
          const cur = readOutreachLedger(cleanPath)
          await new Promise((r) => setTimeout(r, 10))
          cur.campaign_sends.push({
            id: `cmp_${n}`,
            project_id: 'p1',
            kind: 'welcome',
            campaign: 'c1',
            to: `u${n}@example.com`,
            provider: 'resend',
            message_id: `m${n}`,
            sent_at: new Date().toISOString(),
          })
          writeOutreachLedger(cleanPath, cur)
        }),
      ),
    )
    const finalLedger = readOutreachLedger(cleanPath)
    expect(finalLedger.campaign_sends).toHaveLength(4)
  })

  it('enforces global account-level daily-cap across different project directories', async () => {
    const cfgDir = makeTempDir('aisaas-global-cap-cfg-')
    const projDirA = makeTempDir('aisaas-proj-a-')
    const projDirB = makeTempDir('aisaas-proj-b-')
    setTempEnv('AISAAS_CONFIG_DIR', cfgDir)

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/credentials/gmail/access-token')) {
        return new Response(JSON.stringify({ ok: true, access_token: 'ya29.cap_tok' }), { status: 200 })
      }
      if (url.endsWith('/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'shared-sender@company.com' }), { status: 200 })
      }
      if (url.endsWith('/messages/send')) {
        return new Response(JSON.stringify({ id: 'msg_1', threadId: 'thr_1', labelIds: ['SENT'] }), { status: 200 })
      }
      if (url.endsWith('/distributions')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const auth = ['--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--env', 'production', '--json']

    // Send 1 email in Project A (cap=1)
    const resA = await runCli(
      ['growth', 'outreach', 'send', '--project', 'proj-a', '--to', 'a@site1.com', '--campaign', 'c1', '--daily-cap', '1', ...auth],
      { cwd: projDirA },
    )
    expect(resA.exitCode).toBe(EXIT_CODES.OK)

    // Switch to Project B with fresh project ledger -> MUST still be blocked by global account daily-cap=1!
    const resB = await runCli(
      ['growth', 'outreach', 'send', '--project', 'proj-b', '--to', 'b@site2.com', '--campaign', 'c2', '--daily-cap', '1', ...auth],
      { cwd: projDirB },
    )
    expect(resB.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(resB.stdout).error.code).toBe('OUTREACH_DAILY_CAP_REACHED')
  })

  it('classifies hard bounces, auto-replies, exact sender matching, preserves terminal replied, tolerates 404 threads, returns read execution mode, and pre-syncs before followup --send', async () => {
    expect(extractBareEmailAddress('Editor <Editor@Site.COM>')).toBe('editor@site.com')
    expect(extractBareEmailAddress('not-editor@site.com')).toBe('not-editor@site.com')

    // Substring sender must NOT falsely match recipient
    const noSubMatch = classifyThreadMessages(
      { to: 'editor@site.com', message_id: 'm0' },
      {
        id: 't0',
        history_id: '1',
        messages: [
          {
            id: 'm1',
            thread_id: 't0',
            date: '2026-12-25T00:00:00Z',
            from: 'not-editor@site.com',
            to: 'me@app.com',
            subject: 'Re: Hi',
            snippet: '',
            labels: ['SENT'],
            auto_submitted: '',
            precedence: '',
            return_path: '',
          },
        ],
      },
      { ownEmail: 'me@app.com' },
    )
    expect(noSubMatch.outcome).toBe('none')

    const cwd = makeTempDir('aisaas-state-machine-')
    const ledgerPath = join(cwd, '.aisaas', 'outreach-ledger.json')
    mkdirSync(join(cwd, '.aisaas'), { recursive: true })
    const oldDate = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()

    const seed: OutreachLedger = {
      version: 1,
      entries: [
        {
          id: 'out_replied',
          project_id: 'demo',
          to: 'archived@example.com',
          domain: 'example.com',
          campaign: 'c1',
          angle: 'geo_citation',
          subject: 'Archived Reply',
          thread_id: 'thr_archived',
          message_id: 'm_arch',
          status: 'replied',
          sent_at: oldDate,
          last_reply_at: oldDate,
          followups: 0,
        },
        {
          id: 'out_bounce',
          project_id: 'demo',
          to: 'dead@example.com',
          domain: 'example.com',
          campaign: 'c1',
          angle: 'geo_citation',
          subject: 'Bounce Test',
          thread_id: 'thr_bounce',
          message_id: 'm_b0',
          status: 'sent',
          sent_at: oldDate,
          followups: 0,
        },
        {
          id: 'out_ooo',
          project_id: 'demo',
          to: 'vacay@example.com',
          domain: 'example.com',
          campaign: 'c1',
          angle: 'geo_citation',
          subject: 'OOO Test',
          thread_id: 'thr_ooo',
          message_id: 'm_o0',
          status: 'sent',
          sent_at: oldDate,
          followups: 0,
        },
        {
          id: 'out_404',
          project_id: 'demo',
          to: 'gone@example.com',
          domain: 'example.com',
          campaign: 'c1',
          angle: 'geo_citation',
          subject: 'Deleted Thread',
          thread_id: 'thr_404',
          message_id: 'm_404',
          status: 'sent',
          sent_at: oldDate,
          followups: 0,
        },
        {
          id: 'out_fresh_reply',
          project_id: 'demo',
          to: 'justreplied@example.com',
          domain: 'example.com',
          campaign: 'c1',
          angle: 'geo_citation',
          subject: 'Replied Just Before Followup',
          thread_id: 'thr_fresh_reply',
          message_id: 'm_fr0',
          status: 'due_for_followup',
          sent_at: oldDate,
          followups: 0,
        },
        {
          id: 'out_due',
          project_id: 'demo',
          to: 'stillwaiting@example.com',
          domain: 'example.com',
          campaign: 'c1',
          angle: 'geo_citation',
          subject: 'Still Waiting',
          thread_id: 'thr_due',
          message_id: 'm_due0',
          status: 'due_for_followup',
          sent_at: oldDate,
          followups: 0,
        },
      ],
      campaign_sends: [],
    }
    writeFileSync(ledgerPath, JSON.stringify(seed, null, 2), 'utf8')

    // 1. status WITHOUT --sync-replies MUST report execution.mode === 'read'
    const readStatus = await runCli(['growth', 'outreach', 'status', '--project', 'demo', '--json'], { cwd })
    expect(readStatus.exitCode).toBe(EXIT_CODES.OK)
    const readEnv = JSON.parse(readStatus.stdout) as { execution: { mode: string } }
    expect(readEnv.execution.mode).toBe('read')

    let freshReplyArrived = false
    const sentTos: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/credentials/gmail/access-token')) {
        return new Response(JSON.stringify({ ok: true, access_token: 'ya29.sync' }), { status: 200 })
      }
      if (url.endsWith('/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'founder@demo.com' }), { status: 200 })
      }
      if (url.includes('/threads/thr_404')) {
        return new Response(JSON.stringify({ error: { message: 'Not Found' } }), { status: 404 })
      }
      if (url.includes('/threads/thr_archived')) {
        return new Response(JSON.stringify({ id: 'thr_archived', messages: [] }), { status: 200 })
      }
      if (url.includes('/threads/thr_bounce')) {
        return new Response(
          JSON.stringify({
            id: 'thr_bounce',
            messages: [
              {
                id: 'm_b1',
                labelIds: ['INBOX'],
                payload: {
                  headers: [
                    { name: 'From', value: 'mailer-daemon@googlemail.com' },
                    { name: 'Return-Path', value: '<>' },
                    { name: 'Subject', value: 'Delivery Status Notification (Failure)' },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/threads/thr_ooo')) {
        return new Response(
          JSON.stringify({
            id: 'thr_ooo',
            messages: [
              {
                id: 'm_o1',
                labelIds: ['INBOX'],
                payload: {
                  headers: [
                    { name: 'From', value: 'vacay@example.com' },
                    { name: 'Auto-Submitted', value: 'auto-replied' },
                    { name: 'Subject', value: 'Out of Office: Automatic Reply' },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/threads/thr_fresh_reply')) {
        return new Response(
          JSON.stringify({
            id: 'thr_fresh_reply',
            messages: freshReplyArrived
              ? [
                  {
                    id: 'm_fr1',
                    labelIds: ['INBOX'],
                    payload: {
                      headers: [
                        { name: 'From', value: 'justreplied@example.com' },
                        { name: 'Date', value: '2026-12-27T12:00:00Z' },
                      ],
                    },
                  },
                ]
              : [],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/threads/thr_due')) {
        return new Response(JSON.stringify({ id: 'thr_due', messages: [] }), { status: 200 })
      }
      if (url.includes('/messages/m_due0?format=metadata')) {
        return new Response(
          JSON.stringify({
            id: 'm_due0',
            threadId: 'thr_due',
            payload: { headers: [{ name: 'Message-ID', value: '<m_due0@demo.com>' }] },
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/messages/send')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { raw: string }
        const decoded = decodeB64url(parsed.raw)
        const toMatch = /^To:\s*(.+)$/m.exec(decoded)
        sentTos.push(toMatch?.[1]?.trim() ?? '')
        return new Response(
          JSON.stringify({ id: 'msg_followup_new_id', threadId: 'thr_due', labelIds: ['SENT'] }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const auth = ['--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--env', 'production', '--json']

    // 2. status --sync-replies handles bounce, auto_reply, 404 skip, and keeps archived replied terminal
    const syncRes = await runCli(
      ['growth', 'outreach', 'status', '--project', 'demo', '--sync-replies', ...auth],
      { cwd },
    )
    expect(syncRes.exitCode).toBe(EXIT_CODES.OK)
    const syncParsed = JSON.parse(syncRes.stdout) as {
      notices: string[]
      data: {
        summary: { replied: number; bounced: number; auto_reply: number }
        entries: Array<{ id: string; status: string }>
      }
    }
    expect(syncParsed.notices.some((n) => n.includes('404'))).toBe(true)
    const byId = Object.fromEntries(syncParsed.data.entries.map((e) => [e.id, e.status]))
    expect(byId.out_replied).toBe('replied')
    expect(byId.out_bounce).toBe('bounced')
    expect(byId.out_ooo).toBe('auto_reply')
    expect(syncParsed.data.summary.bounced).toBe(1)
    expect(syncParsed.data.summary.auto_reply).toBe(1)

    // 3. Recipient replies AFTER status sync but BEFORE followup --send -> pre-sync catches it and prevents sending!
    freshReplyArrived = true
    const fuRes = await runCli(
      ['growth', 'outreach', 'followup', '--project', 'demo', '--send', '--followup-days', '4', ...auth],
      { cwd },
    )
    expect(fuRes.exitCode).toBe(EXIT_CODES.OK)
    const fuData = JSON.parse(fuRes.stdout).data as {
      sent_count: number
      items: Array<{ id: string; sent: boolean; skipped_reason?: string; message_id?: string }>
    }
    // Only out_due should have been sent (out_fresh_reply caught by pre-sync, out_404 skipped, bounce/ooo/replied excluded)
    expect(sentTos).toEqual(['stillwaiting@example.com'])
    expect(fuData.sent_count).toBe(1)
    expect(fuData.items.find((i) => i.id === 'out_fresh_reply')?.skipped_reason).toBe('already_replied')
    expect(fuData.items.find((i) => i.id === 'out_404')?.skipped_reason).toBe('thread_not_found')

    // Verify ledger updated: out_fresh_reply marked replied, out_due updated message_id to follow-up message ID!
    const updatedLedger = readOutreachLedger(ledgerPath)
    expect(updatedLedger.entries.find((e) => e.id === 'out_fresh_reply')?.status).toBe('replied')
    expect(updatedLedger.entries.find((e) => e.id === 'out_due')?.message_id).toBe('msg_followup_new_id')
  })

  it('supports wrangler env.<env>.d1_databases, robust JSON parsing, subscribed_at->created_at fallback, accurate error classification, and canonical @aisaaskit/kit/email setup guidance', async () => {
    // 1. detectWranglerD1Database with env.<targetEnv>.d1_databases for JSONC and TOML
    const jsoncDir = makeTempDir('aisaas-wjsonc-')
    writeFileSync(
      join(jsoncDir, 'wrangler.jsonc'),
      `{
        // top-level prod db
        "d1_databases": [{ "binding": "DB", "database_name": "prod-db" }],
        "env": {
          "sandbox": {
            "d1_databases": [{ "binding": "DB", "database_name": "sandbox-db" }]
          }
        }
      }`,
      'utf8',
    )
    expect(detectWranglerD1Database(jsoncDir, 'sandbox')).toMatchObject({
      dbName: 'sandbox-db',
      hasEnvBlock: true,
    })
    expect(detectWranglerD1Database(jsoncDir, 'production')).toMatchObject({
      dbName: 'prod-db',
      hasEnvBlock: false,
    })

    const tomlDir = makeTempDir('aisaas-wtoml-')
    writeFileSync(
      join(tomlDir, 'wrangler.toml'),
      `[[d1_databases]]\nbinding = "DB"\ndatabase_name = "top-db"\n\n[[env.sandbox.d1_databases]]\nbinding = "DB"\ndatabase_name = "toml-sandbox-db"\n`,
      'utf8',
    )
    expect(detectWranglerD1Database(tomlDir, 'sandbox')).toMatchObject({
      dbName: 'toml-sandbox-db',
      hasEnvBlock: true,
    })

    // 2. parseWranglerD1JsonOutput ignores [wrangler] banner prefixes
    const noisyStdout = [
      ' ⛅️ wrangler 4.0.0',
      '[wrangler] Warning: using local preview state',
      JSON.stringify([
        { results: [{ status: 'active', cnt: 3 }], success: true },
        { results: [{ id: 's1', email: 'a@x.com', status: 'active', subscribed_at: '2026-12-27T00:00:00Z' }], success: true },
      ]),
    ].join('\n')
    const parsedOut = parseWranglerD1JsonOutput(noisyStdout)
    expect(parsedOut?.[0]?.results?.[0]?.cnt).toBe(3)
    expect(parsedOut?.[1]?.results?.[0]?.email).toBe('a@x.com')

    // 3. Mock wrangler CLI to verify --env sandbox, subscribed_at fallback, auth error vs missing table
    const mockBinDir = makeTempDir('aisaas-mock-wrangler-')
    const mockWrangler = join(mockBinDir, 'wrangler.mjs')
    const argsLog = join(mockBinDir, 'args.log')
    writeFileSync(
      mockWrangler,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n')
const mode = process.env.MOCK_WRANGLER_MODE || 'canonical'
const cmd = args[args.indexOf('--command') + 1] || ''
if (mode === 'auth_fail') {
  console.error('Authentication error [code: 10000]: Invalid API Token')
  process.exit(1)
}
if (mode === 'no_table') {
  console.error('SQLITE_ERROR: no such table: email_subscribers')
  process.exit(1)
}
if (mode === 'legacy_created_at' && cmd.includes('subscribed_at')) {
  console.error('SQLITE_ERROR: no such column: subscribed_at')
  process.exit(1)
}
console.log('[wrangler] Executing on D1...')
console.log(JSON.stringify([
  { results: [{ status: 'active', cnt: 2 }], success: true },
  { results: [{ id: 'sub_1', email: 'alice@example.com', status: 'active', source: 'web', subscribed_at: '2026-12-27T00:00:00Z' }], success: true },
]))
`,
      'utf8',
    )
    chmodSync(mockWrangler, 0o755)
    setTempEnv('AISAAS_WRANGLER_BIN', mockWrangler)

    // 3a. Canonical query with --env sandbox passed through
    setTempEnv('MOCK_WRANGLER_MODE', 'canonical')
    const okSub = await runCli(
      ['growth', 'email', 'subscribers', '--project', 'demo', '--env', 'sandbox', '--json'],
      { cwd: jsoncDir },
    )
    expect(okSub.exitCode).toBe(EXIT_CODES.OK)
    const okData = JSON.parse(okSub.stdout).data as { provisioned: boolean; total: number; database: string }
    expect(okData.provisioned).toBe(true)
    expect(okData.total).toBe(2)
    expect(okData.database).toBe('sandbox-db')
    const recordedArgs = readFileSync(argsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
    expect(recordedArgs[0]).toContain('--env')
    expect(recordedArgs[0]).toContain('sandbox')
    expect(recordedArgs[0]!.join(' ')).toContain('subscribed_at')

    // 3b. Legacy created_at fallback works transparently
    setTempEnv('MOCK_WRANGLER_MODE', 'legacy_created_at')
    const legacySub = await runCli(
      ['growth', 'email', 'subscribers', '--project', 'demo', '--env', 'sandbox', '--json'],
      { cwd: jsoncDir },
    )
    expect(legacySub.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(legacySub.stdout).data.provisioned).toBe(true)

    // 3c. no such table returns provisioned: false with canonical schema & createEmailCaptureHandler
    setTempEnv('MOCK_WRANGLER_MODE', 'no_table')
    const noTbl = await runCli(
      ['growth', 'email', 'subscribers', '--project', 'demo', '--env', 'sandbox', '--json'],
      { cwd: jsoncDir },
    )
    expect(noTbl.exitCode).toBe(EXIT_CODES.OK)
    const noTblData = JSON.parse(noTbl.stdout).data as {
      provisioned: boolean
      setup_guidance: { migration_sql: string; next_steps: string[] }
    }
    expect(noTblData.provisioned).toBe(false)
    expect(noTblData.setup_guidance.migration_sql).toContain('subscribed_at TEXT NOT NULL')
    expect(noTblData.setup_guidance.migration_sql).toContain('unsubscribe_token TEXT NOT NULL UNIQUE')
    expect(noTblData.setup_guidance.next_steps.join('\n')).toContain('createEmailCaptureHandler')
    expect(noTblData.setup_guidance.next_steps.join('\n')).not.toContain('createEmailSubscriberRoutes')

    // 3d. Auth failure returns AWAITING_AUTH error (NEVER fake-green provisioned: false!)
    setTempEnv('MOCK_WRANGLER_MODE', 'auth_fail')
    const authFail = await runCli(
      ['growth', 'email', 'subscribers', '--project', 'demo', '--env', 'sandbox', '--json'],
      { cwd: jsoncDir },
    )
    expect(authFail.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(JSON.parse(authFail.stdout).error.code).toBe('WRANGLER_AUTH_FAILED')
  })

  it('parses multi-column CSV files with headers, injects RFC 8058 unsubscribe headers/footers, isolates per-recipient errors, and sends compliant attribution payloads with notices', async () => {
    const cwd = makeTempDir('aisaas-campaign-fixes-')
    writeFileSync(
      join(cwd, 'subs.csv'),
      [
        'name,email,plan',
        '"Doe, Alice",alice@example.com,pro',
        'Bob,bob@example.com,free',
        'Carol,carol@example.com,pro',
      ].join('\n'),
      'utf8',
    )
    expect(parseRecipientList('@subs.csv', cwd)).toEqual([
      'alice@example.com',
      'bob@example.com',
      'carol@example.com',
    ])

    const resendRequests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = []
    let distPayload: Record<string, unknown> | undefined
    let changePayload: Record<string, unknown> | undefined

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers: Record<string, string> = {}
      if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers)) {
          if (v !== undefined) headers[k.toLowerCase()] = String(v)
        }
      }
      if (url.endsWith('/credentials/resolve')) {
        return new Response(
          JSON.stringify({ ok: true, env_vars: { RESEND_API_KEY: 're_live_test' } }),
          { status: 200 },
        )
      }
      if (url === 'https://api.resend.com/emails') {
        expect(init?.signal).toBeInstanceOf(AbortSignal)
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        resendRequests.push({ headers, body: parsed })
        const toAddr = Array.isArray(parsed.to) ? String(parsed.to[0]) : ''
        if (toAddr === 'bob@example.com') {
          return new Response(JSON.stringify({ message: 'Suppressed recipient' }), { status: 422 })
        }
        return new Response(JSON.stringify({ id: `re_${toAddr}` }), { status: 200 })
      }
      if (url.endsWith('/distributions')) {
        distPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/changes')) {
        changePayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        // Simulate change endpoint failure to test explicit notice!
        return new Response(JSON.stringify({ error: 'temporary changes outage' }), { status: 500 })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await runCli(
      [
        'growth', 'email', 'campaign',
        '--project', 'demo',
        '--env', 'sandbox',
        '--kind', 'newsletter',
        '--subject', 'Product News',
        '--body', 'Big updates this week.',
        '--to', '@subs.csv',
        '--provider', 'resend',
        '--from', 'hello@demo.example.com',
        '--site-url', 'https://demo.example.com',
        '--campaign', 'news-dec',
        '--url', 'http://127.0.0.1:8787',
        '--token', CONSOLE_TOKEN,
        '--allow-insecure-http',
        '--json',
      ],
      { cwd },
    )

    // Partial failure returns non-zero exit code WITHOUT losing alice & carol delivery or attribution!
    expect(res.exitCode).toBe(EXIT_CODES.EXECUTION_FAILED)
    const env = JSON.parse(res.stdout) as {
      error: { code: string }
      notices: string[]
      data: {
        sent_count: number
        delivered: Array<{ to: string }>
        failed_count: number
        failed_recipients: Array<{ to: string; code: string }>
        attribution: { distribution_logged: boolean; change_logged: boolean }
      }
    }
    expect(env.error.code).toBe('CAMPAIGN_PARTIAL_FAILURE')
    expect(env.data.sent_count).toBe(2)
    expect(env.data.delivered.map((d) => d.to)).toEqual(['alice@example.com', 'carol@example.com'])
    expect(env.data.failed_count).toBe(1)
    expect(env.data.failed_recipients[0]?.to).toBe('bob@example.com')

    // Verify Idempotency-Key + RFC 8058 headers + unsubscribe link in both text and html
    expect(resendRequests).toHaveLength(3)
    expect(resendRequests[0]?.headers['idempotency-key']).toBe('campaign:demo:news-dec:alice@example.com')
    expect(resendRequests[0]?.body.headers).toEqual({
      'List-Unsubscribe': '<https://demo.example.com/api/email/unsubscribe>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    })
    expect(String(resendRequests[0]?.body.text)).toContain('https://demo.example.com/api/email/unsubscribe')
    expect(String(resendRequests[0]?.body.html)).toContain('https://demo.example.com/api/email/unsubscribe')

    // Verify compliant attribution payloads + allow-insecure-http passthrough + failure notice
    expect(distPayload?.kind).toBe('newsletter')
    expect(changePayload).toMatchObject({
      title: expect.any(String),
      hypothesis: expect.any(String),
      metric: expect.any(String),
      direction: 'up',
      deployed_at: expect.any(String),
      idempotency_key: expect.any(String),
    })
    expect(env.data.attribution.distribution_logged).toBe(true)
    expect(env.data.attribution.change_logged).toBe(false)
    expect(env.notices.some((n) => n.includes('Console change attribution failed'))).toBe(true)

    // Verify Gmail provider campaign ALSO injects RFC 8058 List-Unsubscribe headers & footer into raw MIME
    let gmailRawMime = ''
    const gmailFetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/credentials/gmail/access-token')) {
        return new Response(JSON.stringify({ ok: true, access_token: 'ya29.cmp_gmail' }), { status: 200 })
      }
      if (url.endsWith('/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'sender@demo.example.com' }), { status: 200 })
      }
      if (url.endsWith('/messages/send')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { raw: string }
        gmailRawMime = decodeB64url(parsed.raw)
        return new Response(JSON.stringify({ id: 'gm_1', threadId: 'gt_1', labelIds: ['SENT'] }), { status: 200 })
      }
      if (url.endsWith('/distributions') || url.endsWith('/changes')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', gmailFetchMock)

    const gmailCmp = await runCli(
      [
        'growth', 'email', 'campaign',
        '--project', 'demo',
        '--env', 'sandbox',
        '--kind', 'welcome',
        '--to', 'dave@example.com',
        '--provider', 'gmail',
        '--site-url', 'https://demo.example.com',
        '--campaign', 'welcome-gmail',
        '--url', CONSOLE_URL,
        '--token', CONSOLE_TOKEN,
        '--json',
      ],
      { cwd },
    )
    expect(gmailCmp.exitCode).toBe(EXIT_CODES.OK)
    expect(gmailRawMime).toContain('List-Unsubscribe: <https://demo.example.com/api/email/unsubscribe>\r\n')
    expect(gmailRawMime).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n')
    expect(gmailRawMime).toContain('Content-Transfer-Encoding: base64\r\n')
    const mimeBodyB64 = gmailRawMime.split('\r\n\r\n')[1]!.replace(/\r\n/g, '')
    expect(Buffer.from(mimeBodyB64, 'base64').toString('utf8')).toContain(
      'https://demo.example.com/api/email/unsubscribe',
    )
  })
})
