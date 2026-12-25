import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/core/contracts'
import { runCli } from '../index.js'
import { MAIL_USER_AGENT } from '../services/mail.js'
import type { OutreachLedger } from '../services/email-growth.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const CONSOLE_URL = 'https://console.test.aisaaskit.app'
const CONSOLE_TOKEN = 'tok_test_console_secret_999'
const OAUTH_REFRESH = '1//test_refresh_secret_abc'
const OAUTH_CLIENT_SECRET = 'GOCSPX-test-secret-xyz'
const OAUTH_ACCESS_TOKEN = 'ya29.test_access_token_secret_777'

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  bodyText: string
}

function normalizeHeaders(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headersInit) return out
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => {
      out[k.toLowerCase()] = v
    })
  } else if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) {
      out[k.toLowerCase()] = v
    }
  } else {
    for (const [k, v] of Object.entries(headersInit)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v)
    }
  }
  return out
}

function b64url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function createMockFetch(opts?: {
  seoPayload?: Record<string, unknown>
  threadsById?: Record<string, { id: string; messages: Array<Record<string, unknown>> }>
}) {
  const calls: RecordedCall[] = []
  let sendCounter = 0
  let draftCounter = 0

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = normalizeHeaders(init?.headers)
    const bodyText = typeof init?.body === 'string' ? init.body : ''
    calls.push({ url, method, headers, bodyText })

    // 1. Console Vault credential resolve
    if (url === `${CONSOLE_URL}/v1/control/credentials/resolve` && method === 'POST') {
      const reqBody = bodyText ? (JSON.parse(bodyText) as { keys?: string[] }) : {}
      if (reqBody.keys?.includes('resend_api_key')) {
        return new Response(
          JSON.stringify({
            ok: true,
            credentials: {
              resend_api_key: {
                env_vars: { RESEND_API_KEY: 're_test_secret_123' },
              },
            },
            env_vars: { RESEND_API_KEY: 're_test_secret_123' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          credentials: {
            gmail_oauth: {
              env_vars: {
                GMAIL_REFRESH_TOKEN: OAUTH_REFRESH,
                GMAIL_CLIENT_ID: 'client-id-123.apps.googleusercontent.com',
                GMAIL_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
              },
            },
          },
          env_vars: {
            GMAIL_REFRESH_TOKEN: OAUTH_REFRESH,
            GMAIL_CLIENT_ID: 'client-id-123.apps.googleusercontent.com',
            GMAIL_CLIENT_SECRET: OAUTH_CLIENT_SECRET,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    // 2. Google OAuth token exchange
    if (url === 'https://oauth2.googleapis.com/token' && method === 'POST') {
      return new Response(
        JSON.stringify({
          access_token: OAUTH_ACCESS_TOKEN,
          expires_in: 3600,
          token_type: 'Bearer',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    // 3. Console SEO endpoint
    if (url.startsWith(`${CONSOLE_URL}/v1/projects/`) && url.includes('/seo')) {
      return new Response(
        JSON.stringify(
          opts?.seoPayload ?? {
            domain: 'shopguard.com',
            openseo: {
              third_party_sources: [
                { domain: 'saashub.com', citations: 14, dr: 78, url: 'https://www.saashub.com/shopguard' },
                { domain: 'shopifyblog.example.com', citations: 9, dr: 65, sample_url: 'https://shopifyblog.example.com/chargebacks' },
                { domain: 'shopguard.com', citations: 50, dr: 40 },
              ],
              ai_sources: [
                { domain: 'chargebackguide.io', ai_citations: 18, authority: 72, url: 'https://chargebackguide.io/tools' },
              ],
              high_citation_domains: ['ecommercenews.org'],
            },
          },
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    // 4. Console distributions & changes attribution endpoints
    if (
      url.startsWith(`${CONSOLE_URL}/v1/projects/`) &&
      (url.endsWith('/distributions') || url.endsWith('/changes')) &&
      method === 'POST'
    ) {
      return new Response(JSON.stringify({ ok: true, id: 'attr_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    // 5. Gmail API endpoints
    if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/profile') {
      return new Response(
        JSON.stringify({
          emailAddress: 'founder@shopguard.com',
          messagesTotal: 142,
          threadsTotal: 89,
          historyId: '987654',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages?')) {
      return new Response(
        JSON.stringify({
          messages: [{ id: 'msg_101', threadId: 'thr_101' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages/msg_101?format=metadata')) {
      return new Response(
        JSON.stringify({
          id: 'msg_101',
          threadId: 'thr_101',
          snippet: 'Your listing is live on SaaSHub',
          labelIds: ['INBOX', 'UNREAD'],
          payload: {
            headers: [
              { name: 'From', value: 'hello@saashub.com' },
              { name: 'To', value: 'founder@shopguard.com' },
              { name: 'Subject', value: 'ShopGuard is now listed' },
              { name: 'Date', value: 'Tue, 22 Dec 2026 10:00:00 +0000' },
              { name: 'Message-ID', value: '<orig-101@saashub.com>' },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages/msg_101?format=full')) {
      return new Response(
        JSON.stringify({
          id: 'msg_101',
          threadId: 'thr_101',
          labelIds: ['INBOX', 'UNREAD'],
          payload: {
            mimeType: 'multipart/alternative',
            headers: [
              { name: 'From', value: 'hello@saashub.com' },
              { name: 'To', value: 'founder@shopguard.com' },
              { name: 'Subject', value: 'ShopGuard is now listed' },
              { name: 'Date', value: 'Tue, 22 Dec 2026 10:00:00 +0000' },
              { name: 'Message-ID', value: '<orig-101@saashub.com>' },
            ],
            parts: [
              {
                mimeType: 'text/plain',
                body: { data: b64url('Congrats! ShopGuard is live at https://www.saashub.com/shopguard') },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url.includes('/messages/msg_sent_') && url.includes('format=metadata')) {
      const m = /\/messages\/(msg_sent_\d+)/.exec(url)
      const id = m?.[1] ?? 'msg_sent_1'
      return new Response(
        JSON.stringify({
          id,
          threadId: id.replace('msg_', 'thr_'),
          payload: {
            headers: [{ name: 'Message-ID', value: `<${id}@shopguard.com>` }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/drafts' && method === 'POST') {
      draftCounter += 1
      const parsed = JSON.parse(bodyText) as { message?: { threadId?: string } }
      return new Response(
        JSON.stringify({
          id: `draft_${draftCounter}`,
          message: {
            id: `msg_draft_${draftCounter}`,
            threadId: parsed.message?.threadId ?? `thr_draft_${draftCounter}`,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send' && method === 'POST') {
      sendCounter += 1
      const parsed = JSON.parse(bodyText) as { threadId?: string }
      return new Response(
        JSON.stringify({
          id: `msg_sent_${sendCounter}`,
          threadId: parsed.threadId ?? `thr_sent_${sendCounter}`,
          labelIds: ['SENT'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/msg_101/modify' && method === 'POST') {
      return new Response(
        JSON.stringify({
          id: 'msg_101',
          threadId: 'thr_101',
          labelIds: ['INBOX', 'TRIAGED'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/threads/')) {
      const m = /\/threads\/([^?]+)/.exec(url)
      const tid = decodeURIComponent(m?.[1] ?? '')
      const thread = opts?.threadsById?.[tid] ?? { id: tid, messages: [] }
      return new Response(JSON.stringify(thread), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    // 6. Resend API endpoint
    if (url === 'https://api.resend.com/emails' && method === 'POST') {
      sendCounter += 1
      return new Response(JSON.stringify({ id: `re_msg_${sendCounter}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    return new Response(JSON.stringify({ error: `Unhandled mock URL: ${method} ${url}` }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  })

  return { fetchMock, calls }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Native mail, growth outreach, and growth email CLI commands', () => {
  it('registers mail and growth outreach/email commands cleanly in schema --json', async () => {
    const catalogRes = await runCli(['schema', '--json'])
    expect(catalogRes.exitCode).toBe(EXIT_CODES.OK)
    const catalog = CliEnvelopeSchema.parse(JSON.parse(catalogRes.stdout)).data as {
      services: Array<{ service: string }>
    }
    expect(catalog.services.map((s) => s.service)).toContain('mail')

    const mailSchemaRes = await runCli(['schema', 'mail', '--json'])
    expect(mailSchemaRes.exitCode).toBe(EXIT_CODES.OK)
    const mailGroups = (JSON.parse(mailSchemaRes.stdout).data as {
      groups: Array<{ commands: Array<{ id: string }> }>
    }).groups
    const mailIds = mailGroups.flatMap((g) => g.commands.map((c) => c.id)).sort()
    expect(mailIds).toEqual([
      'mail.draft',
      'mail.list',
      'mail.modify',
      'mail.profile',
      'mail.read',
      'mail.send',
    ])

    const outreachSchemaRes = await runCli(['schema', 'growth outreach', '--json'])
    expect(outreachSchemaRes.exitCode).toBe(EXIT_CODES.OK)
    const outreachIds = (JSON.parse(outreachSchemaRes.stdout).data as {
      commands: Array<{ id: string }>
    }).commands.map((c) => c.id)
    expect(outreachIds).toEqual([
      'growth.outreach.draft',
      'growth.outreach.followup',
      'growth.outreach.send',
      'growth.outreach.status',
      'growth.outreach.targets',
    ])

    const emailSchemaRes = await runCli(['schema', 'growth email', '--json'])
    expect(emailSchemaRes.exitCode).toBe(EXIT_CODES.OK)
    const emailIds = (JSON.parse(emailSchemaRes.stdout).data as {
      commands: Array<{ id: string }>
    }).commands.map((c) => c.id)
    expect(emailIds).toEqual([
      'growth.email.campaign',
      'growth.email.subscribers',
      'growth.email.templates',
    ])
  })

  it('executes mail profile, list (-q/-n/--label), read, draft (--reply-to), send (--dry-run & live), and modify without leaking tokens', async () => {
    const { fetchMock, calls } = createMockFetch()
    vi.stubGlobal('fetch', fetchMock)

    const authFlags = ['--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--env', 'production', '--json']

    // 1. mail profile
    const profRes = await runCli(['mail', 'profile', ...authFlags])
    expect(profRes.exitCode).toBe(EXIT_CODES.OK)
    const profData = JSON.parse(profRes.stdout).data as { email: string; messages_total: number }
    expect(profData.email).toBe('founder@shopguard.com')
    expect(profData.messages_total).toBe(142)

    // Verify vault resolve sent AISaaSKit-CLI/1.0 User-Agent and exact keys payload
    const vaultCall = calls.find((c) => c.url.endsWith('/v1/control/credentials/resolve'))
    expect(vaultCall).toBeDefined()
    expect(vaultCall?.headers['user-agent']).toBe(MAIL_USER_AGENT)
    expect(JSON.parse(vaultCall!.bodyText)).toEqual({ keys: ['gmail_oauth'] })

    // Verify no secret leaked to stdout
    expect(profRes.stdout).not.toContain(OAUTH_REFRESH)
    expect(profRes.stdout).not.toContain(OAUTH_CLIENT_SECRET)
    expect(profRes.stdout).not.toContain(OAUTH_ACCESS_TOKEN)

    // 2. mail list with -q, -n, --label
    const listRes = await runCli(['mail', 'list', '-q', 'from:saashub', '-n', '5', '--label', 'INBOX', ...authFlags])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    const listEnv = JSON.parse(listRes.stdout) as { notices: string[]; data: { count: number; messages: Array<{ id: string; subject: string }> } }
    expect(listEnv.notices).toEqual([])
    expect(listEnv.data.count).toBe(1)
    expect(listEnv.data.messages[0]?.subject).toBe('ShopGuard is now listed')

    // 3. mail read positional + --max-chars
    const readRes = await runCli(['mail', 'read', 'msg_101', '--max-chars', '25', ...authFlags])
    expect(readRes.exitCode).toBe(EXIT_CODES.OK)
    const readData = JSON.parse(readRes.stdout).data as { id: string; body: string }
    expect(readData.id).toBe('msg_101')
    expect(readData.body).toContain('Congrats! ShopGuard is li')
    expect(readData.body).toContain('[truncated]')

    // 4. mail draft with --reply-to
    const draftRes = await runCli([
      'mail',
      'draft',
      '--to',
      'hello@saashub.com',
      '--subject',
      'Re: ShopGuard is now listed',
      '--body',
      'Thanks for listing us!',
      '--reply-to',
      'msg_101',
      ...authFlags,
    ])
    expect(draftRes.exitCode).toBe(EXIT_CODES.OK)
    const draftData = JSON.parse(draftRes.stdout).data as { draft_id: string; thread_id: string; sent: boolean }
    expect(draftData.draft_id).toBe('draft_1')
    expect(draftData.thread_id).toBe('thr_101')
    expect(draftData.sent).toBe(false)

    // 5. mail send --dry-run makes zero additional HTTP calls
    const callCountBeforeDryRun = calls.length
    const drySendRes = await runCli([
      'mail',
      'send',
      '--to',
      'editor@example.com',
      '--subject',
      'Preview test',
      '--body',
      'Hello dry run',
      '--dry-run',
      '--json',
    ])
    expect(drySendRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls.length).toBe(callCountBeforeDryRun)
    const drySendData = JSON.parse(drySendRes.stdout).data as { dry_run: boolean; sent: boolean }
    expect(drySendData.dry_run).toBe(true)
    expect(drySendData.sent).toBe(false)

    // 6. mail send live
    const liveSendRes = await runCli([
      'mail',
      'send',
      '--to',
      'editor@example.com',
      '--subject',
      'Live test',
      '--body',
      'Hello live',
      ...authFlags,
    ])
    expect(liveSendRes.exitCode).toBe(EXIT_CODES.OK)
    const liveSendData = JSON.parse(liveSendRes.stdout).data as { message_id: string; sent: boolean }
    expect(liveSendData.sent).toBe(true)
    expect(liveSendData.message_id).toBe('msg_sent_1')

    // 7. mail modify
    const modRes = await runCli([
      'mail',
      'modify',
      'msg_101',
      '--add-label',
      'TRIAGED',
      '--remove-label',
      'UNREAD',
      ...authFlags,
    ])
    expect(modRes.exitCode).toBe(EXIT_CODES.OK)
    const modData = JSON.parse(modRes.stdout).data as { id: string; labels: string[] }
    expect(modData.id).toBe('msg_101')
    expect(modData.labels).toContain('TRIAGED')
  })

  it('runs full growth outreach workflow: targets, draft (+Gmail draft), send (dedup + daily cap + attribution), status (--sync-replies), and followup', async () => {
    const cwd = makeTempDir('aisaas-outreach-')
    const { fetchMock, calls } = createMockFetch({
      threadsById: {
        thr_sent_1: {
          id: 'thr_sent_1',
          messages: [
            {
              id: 'msg_sent_1',
              threadId: 'thr_sent_1',
              labelIds: ['SENT'],
              payload: { headers: [{ name: 'From', value: 'founder@shopguard.com' }] },
            },
            {
              id: 'msg_reply_1',
              threadId: 'thr_sent_1',
              labelIds: ['INBOX'],
              payload: {
                headers: [
                  { name: 'From', value: 'Editor <editor@chargebackguide.io>' },
                  { name: 'Date', value: 'Thu, 24 Dec 2026 08:00:00 +0000' },
                ],
              },
            },
          ],
        },
        thr_sent_2: {
          id: 'thr_sent_2',
          messages: [
            {
              id: 'msg_sent_2',
              threadId: 'thr_sent_2',
              labelIds: ['SENT'],
              payload: { headers: [{ name: 'From', value: 'founder@shopguard.com' }] },
            },
          ],
        },
      },
    })
    vi.stubGlobal('fetch', fetchMock)

    const authFlags = ['--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--env', 'production', '--json']

    // 1. growth outreach targets
    const targetsRes = await runCli(
      ['growth', 'outreach', 'targets', '--project', 'shopguard', ...authFlags],
      { cwd },
    )
    expect(targetsRes.exitCode).toBe(EXIT_CODES.OK)
    const targetsData = JSON.parse(targetsRes.stdout).data as {
      total_found: number
      targets: Array<{ domain: string; suggested_angle: string; utm_preview: string }>
    }
    expect(targetsData.total_found).toBe(4)
    expect(targetsData.targets.map((t) => t.domain)).not.toContain('shopguard.com')
    expect(targetsData.targets[0]?.domain).toBe('chargebackguide.io')
    expect(targetsData.targets[0]?.suggested_angle).toBe('geo_citation')
    expect(targetsData.targets[0]?.utm_preview).toContain('utm_source=email_outreach')
    const saashub = targetsData.targets.find((t) => t.domain === 'saashub.com')
    expect(saashub?.suggested_angle).toBe('directory')

    // 2. growth outreach draft with --create-gmail-draft
    const draftRes = await runCli(
      [
        'growth',
        'outreach',
        'draft',
        '--project',
        'shopguard',
        '--to',
        'editor@chargebackguide.io',
        '--domain',
        'chargebackguide.io',
        '--contact',
        'Alex',
        '--angle',
        'geo_citation',
        '--campaign',
        'q4-geo',
        '--create-gmail-draft',
        ...authFlags,
      ],
      { cwd },
    )
    expect(draftRes.exitCode).toBe(EXIT_CODES.OK)
    const draftData = JSON.parse(draftRes.stdout).data as {
      subject: string
      body: string
      gmail_draft_created: boolean
      gmail_draft?: { draft_id: string }
    }
    expect(draftData.body).toContain('Hi Alex,')
    expect(draftData.body).toContain('utm_campaign=q4-geo')
    expect(draftData.gmail_draft_created).toBe(true)
    expect(draftData.gmail_draft?.draft_id).toBe('draft_1')

    // 3. growth outreach send (first recipient)
    const send1Res = await runCli(
      [
        'growth',
        'outreach',
        'send',
        '--project',
        'shopguard',
        '--to',
        'editor@chargebackguide.io',
        '--domain',
        'chargebackguide.io',
        '--campaign',
        'q4-geo',
        '--daily-cap',
        '2',
        ...authFlags,
      ],
      { cwd },
    )
    expect(send1Res.exitCode).toBe(EXIT_CODES.OK)
    const send1Data = JSON.parse(send1Res.stdout).data as {
      sent: boolean
      distribution_logged: boolean
      entry: { id: string; thread_id: string }
    }
    expect(send1Data.sent).toBe(true)
    expect(send1Data.distribution_logged).toBe(true)
    expect(send1Data.entry.thread_id).toBe('thr_sent_1')
    expect(calls.some((c) => c.url.endsWith('/v1/projects/shopguard/environments/production/distributions'))).toBe(true)

    // 4. Duplicate send blocked
    const dupRes = await runCli(
      [
        'growth',
        'outreach',
        'send',
        '--project',
        'shopguard',
        '--to',
        'editor@chargebackguide.io',
        '--campaign',
        'q4-geo',
        ...authFlags,
      ],
      { cwd },
    )
    expect(dupRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
    expect(JSON.parse(dupRes.stdout).error.code).toBe('OUTREACH_DUPLICATE')

    // 5. Second recipient succeeds (reaches daily-cap 2)
    const send2Res = await runCli(
      [
        'growth',
        'outreach',
        'send',
        '--project',
        'shopguard',
        '--to',
        'ops@saashub.com',
        '--domain',
        'saashub.com',
        '--campaign',
        'q4-geo',
        '--daily-cap',
        '2',
        ...authFlags,
      ],
      { cwd },
    )
    expect(send2Res.exitCode).toBe(EXIT_CODES.OK)

    // 6. Third recipient hits daily-cap 2
    const capRes = await runCli(
      [
        'growth',
        'outreach',
        'send',
        '--project',
        'shopguard',
        '--to',
        'hello@ecommercenews.org',
        '--campaign',
        'q4-geo',
        '--daily-cap',
        '2',
        ...authFlags,
      ],
      { cwd },
    )
    expect(capRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(capRes.stdout).error.code).toBe('OUTREACH_DAILY_CAP_REACHED')

    // Age second entry in local ledger by 6 days to trigger due_for_followup
    const ledgerPath = join(cwd, '.aisaas', 'outreach-ledger.json')
    expect(existsSync(ledgerPath)).toBe(true)
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as OutreachLedger
    const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString()
    ledger.entries[1]!.sent_at = sixDaysAgo
    writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), 'utf8')

    // 7. growth outreach status --sync-replies
    const statusRes = await runCli(
      [
        'growth',
        'outreach',
        'status',
        '--project',
        'shopguard',
        '--sync-replies',
        '--followup-days',
        '4',
        ...authFlags,
      ],
      { cwd },
    )
    expect(statusRes.exitCode).toBe(EXIT_CODES.OK)
    const statusData = JSON.parse(statusRes.stdout).data as {
      summary: { total: number; replied: number; due_for_followup: number; awaiting_reply: number }
      entries: Array<{ to: string; status: string }>
    }
    expect(statusData.summary.total).toBe(2)
    expect(statusData.summary.replied).toBe(1)
    expect(statusData.summary.due_for_followup).toBe(1)
    expect(statusData.entries.find((e) => e.to === 'editor@chargebackguide.io')?.status).toBe('replied')
    expect(statusData.entries.find((e) => e.to === 'ops@saashub.com')?.status).toBe('due_for_followup')

    // 8. growth outreach followup preview (default without --send)
    const previewFuRes = await runCli(
      ['growth', 'outreach', 'followup', '--project', 'shopguard', '--followup-days', '4', '--json'],
      { cwd },
    )
    expect(previewFuRes.exitCode).toBe(EXIT_CODES.OK)
    const previewFuData = JSON.parse(previewFuRes.stdout).data as {
      mode: string
      due_count: number
      sent_count: number
      items: Array<{ to: string; subject: string; sent: boolean }>
    }
    expect(previewFuData.mode).toBe('preview')
    expect(previewFuData.due_count).toBe(1)
    expect(previewFuData.sent_count).toBe(0)
    expect(previewFuData.items[0]?.to).toBe('ops@saashub.com')
    expect(previewFuData.items[0]?.subject).toMatch(/^Re: /)

    // 9. growth outreach followup --send
    const sendFuRes = await runCli(
      [
        'growth',
        'outreach',
        'followup',
        '--project',
        'shopguard',
        '--followup-days',
        '4',
        '--send',
        '--daily-cap',
        '10',
        ...authFlags,
      ],
      { cwd },
    )
    expect(sendFuRes.exitCode).toBe(EXIT_CODES.OK)
    const sendFuData = JSON.parse(sendFuRes.stdout).data as {
      mode: string
      sent_count: number
      items: Array<{ to: string; thread_id: string; followup_number: number; sent: boolean }>
    }
    expect(sendFuData.mode).toBe('sent')
    expect(sendFuData.sent_count).toBe(1)
    expect(sendFuData.items[0]?.thread_id).toBe('thr_sent_2')
    expect(sendFuData.items[0]?.followup_number).toBe(1)

    const updatedLedger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as OutreachLedger
    expect(updatedLedger.entries[1]?.followups).toBe(1)
    expect(updatedLedger.entries[1]?.status).toBe('awaiting_reply')
  })

  it('supports growth email templates, subscribers setup guidance, and campaign (dry-run, Gmail send + dedup, Resend send)', async () => {
    const cwd = makeTempDir('aisaas-email-growth-')
    const { fetchMock, calls } = createMockFetch()
    vi.stubGlobal('fetch', fetchMock)

    const authFlags = ['--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--env', 'production', '--json']

    // 1. growth email templates (single kind)
    const tplRes = await runCli(
      [
        'growth',
        'email',
        'templates',
        '--kind',
        'welcome',
        '--project',
        'shopguard',
        '--name',
        'ShopGuard',
        '--url',
        'https://shopguard.com',
        '--json',
      ],
      { cwd },
    )
    expect(tplRes.exitCode).toBe(EXIT_CODES.OK)
    const tplData = JSON.parse(tplRes.stdout).data as {
      template: { kind: string; cta_url: string; subject: string; html_body: string }
    }
    expect(tplData.template.kind).toBe('welcome')
    expect(tplData.template.cta_url).toContain('utm_source=email')
    expect(tplData.template.cta_url).toContain('utm_medium=lifecycle')
    expect(tplData.template.cta_url).toContain('utm_campaign=welcome')
    expect(tplData.template.html_body).toContain('ShopGuard')

    // 2. growth email templates (all 4 when --kind omitted)
    const allTplRes = await runCli(['growth', 'email', 'templates', '--project', 'shopguard', '--json'], { cwd })
    expect(allTplRes.exitCode).toBe(EXIT_CODES.OK)
    const allKinds = (JSON.parse(allTplRes.stdout).data as { templates: Array<{ kind: string }> }).templates.map(
      (t) => t.kind,
    )
    expect(allKinds).toEqual(['welcome', 'activation_nudge', 'export_delivery', 'winback'])

    // 3. growth email subscribers (unprovisioned directory -> setup guidance pointing to @aisaaskit/kit/email)
    const subRes = await runCli(['growth', 'email', 'subscribers', '--project', 'shopguard', '--json'], { cwd })
    expect(subRes.exitCode).toBe(EXIT_CODES.OK)
    const subData = JSON.parse(subRes.stdout).data as {
      provisioned: boolean
      setup_guidance: { package: string; migration_sql: string }
    }
    expect(subData.provisioned).toBe(false)
    expect(subData.setup_guidance.package).toBe('@aisaaskit/kit/email')
    expect(subData.setup_guidance.migration_sql).toContain('email_subscribers')

    // 4. growth email campaign --dry-run (from @file list)
    mkdirSync(join(cwd, 'lists'), { recursive: true })
    writeFileSync(
      join(cwd, 'lists', 'subs.json'),
      JSON.stringify(['alice@example.com', { email: 'bob@example.com' }, 'alice@example.com']),
      'utf8',
    )
    const dryCmpRes = await runCli(
      [
        'growth',
        'email',
        'campaign',
        '--project',
        'shopguard',
        '--kind',
        'activation_nudge',
        '--to',
        '@lists/subs.json',
        '--campaign',
        'dec-nudge',
        '--site-url',
        'https://shopguard.com',
        '--dry-run',
        '--json',
      ],
      { cwd },
    )
    expect(dryCmpRes.exitCode).toBe(EXIT_CODES.OK)
    const dryCmpData = JSON.parse(dryCmpRes.stdout).data as {
      dry_run: boolean
      recipients_total: number
      recipients_to_send: string[]
      utm_url: string
    }
    expect(dryCmpData.dry_run).toBe(true)
    expect(dryCmpData.recipients_total).toBe(2)
    expect(dryCmpData.recipients_to_send).toEqual(['alice@example.com', 'bob@example.com'])
    expect(dryCmpData.utm_url).toContain('utm_campaign=dec-nudge')
    expect(calls.length).toBe(0)

    // 5. growth email campaign live send via Gmail with daily-cap=1
    const liveCmpRes = await runCli(
      [
        'growth',
        'email',
        'campaign',
        '--project',
        'shopguard',
        '--kind',
        'activation_nudge',
        '--to',
        'alice@example.com,bob@example.com',
        '--campaign',
        'dec-nudge',
        '--provider',
        'gmail',
        '--daily-cap',
        '1',
        ...authFlags,
      ],
      { cwd },
    )
    expect(liveCmpRes.exitCode).toBe(EXIT_CODES.OK)
    const liveCmpData = JSON.parse(liveCmpRes.stdout).data as {
      sent_count: number
      delivered: Array<{ to: string }>
      skipped_daily_cap: string[]
      attribution: { distribution_logged: boolean; change_logged: boolean }
    }
    expect(liveCmpData.sent_count).toBe(1)
    expect(liveCmpData.delivered[0]?.to).toBe('alice@example.com')
    expect(liveCmpData.skipped_daily_cap).toEqual(['bob@example.com'])
    expect(liveCmpData.attribution.distribution_logged).toBe(true)
    expect(liveCmpData.attribution.change_logged).toBe(true)

    // 6. Re-running same campaign deduplicates alice and delivers bob when cap raised
    const secondCmpRes = await runCli(
      [
        'growth',
        'email',
        'campaign',
        '--project',
        'shopguard',
        '--kind',
        'activation_nudge',
        '--to',
        'alice@example.com,bob@example.com',
        '--campaign',
        'dec-nudge',
        '--provider',
        'gmail',
        '--daily-cap',
        '5',
        ...authFlags,
      ],
      { cwd },
    )
    expect(secondCmpRes.exitCode).toBe(EXIT_CODES.OK)
    const secondCmpData = JSON.parse(secondCmpRes.stdout).data as {
      sent_count: number
      skipped_duplicate: string[]
      delivered: Array<{ to: string }>
    }
    expect(secondCmpData.skipped_duplicate).toEqual(['alice@example.com'])
    expect(secondCmpData.sent_count).toBe(1)
    expect(secondCmpData.delivered[0]?.to).toBe('bob@example.com')

    // 7. growth email campaign via Resend provider
    const resendRes = await runCli(
      [
        'growth',
        'email',
        'campaign',
        '--project',
        'shopguard',
        '--kind',
        'newsletter',
        '--to',
        'carol@example.com',
        '--subject',
        'December Product Update',
        '--body',
        'We shipped faster dispute evidence packs.',
        '--provider',
        'resend',
        '--campaign',
        'dec-newsletter',
        ...authFlags,
      ],
      { cwd },
    )
    expect(resendRes.exitCode).toBe(EXIT_CODES.OK)
    const resendData = JSON.parse(resendRes.stdout).data as {
      provider: string
      sent_count: number
      delivered: Array<{ to: string; message_id: string }>
    }
    expect(resendData.provider).toBe('resend')
    expect(resendData.sent_count).toBe(1)
    expect(resendData.delivered[0]?.message_id).toMatch(/^re_msg_/)
    expect(calls.some((c) => c.url === 'https://api.resend.com/emails')).toBe(true)
  })
})
