import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import { MAIL_USER_AGENT } from '../services/growth/mail.js'
import { isValidEmailAddress, type OutreachLedger } from '../services/growth/email-growth.js'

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
            domain: 'dtcshield.com',
            openseo: {
              third_party_sources: [
                { domain: 'saashub.com', citations: 14, dr: 78, url: 'https://www.saashub.com/dtcshield' },
                { domain: 'shopifyblog.example.com', citations: 9, dr: 65, sample_url: 'https://shopifyblog.example.com/chargebacks' },
                { domain: 'dtcshield.com', citations: 50, dr: 40 },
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
          emailAddress: 'founder@dtcshield.com',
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
              { name: 'To', value: 'founder@dtcshield.com' },
              { name: 'Subject', value: 'DTCShield is now listed' },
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
              { name: 'To', value: 'founder@dtcshield.com' },
              { name: 'Subject', value: 'DTCShield is now listed' },
              { name: 'Date', value: 'Tue, 22 Dec 2026 10:00:00 +0000' },
              { name: 'Message-ID', value: '<orig-101@saashub.com>' },
            ],
            parts: [
              {
                mimeType: 'text/plain',
                body: { data: b64url('Congrats! DTCShield is live at https://www.saashub.com/dtcshield') },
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
            headers: [{ name: 'Message-ID', value: `<${id}@dtcshield.com>` }],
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
      services: Array<{ service: string; groups?: string[] }>
    }
    const growthService = catalog.services.find((s) => s.service === 'growth')
    expect(growthService).toBeDefined()
    expect(growthService?.groups).toContain('mail')
    expect(growthService?.groups).toContain('outreach')
    expect(growthService?.groups).toContain('email')

    const mailSchemaRes = await runCli(['schema', 'growth mail', '--json'])
    expect(mailSchemaRes.exitCode).toBe(EXIT_CODES.OK)
    const mailData = JSON.parse(mailSchemaRes.stdout).data as {
      level: string
      service: string
      resource: string
      commands: Array<{ id: string }>
    }
    expect(mailData.level).toBe('resource')
    expect(mailData.service).toBe('growth')
    expect(mailData.resource).toBe('growth mail')
    const mailIds = mailData.commands.map((c) => c.id).sort()
    expect(mailIds).toEqual([
      'growth.mail.draft',
      'growth.mail.list',
      'growth.mail.modify',
      'growth.mail.profile',
      'growth.mail.read',
      'growth.mail.send',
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
    const profRes = await runCli(['growth', 'mail', 'profile', ...authFlags])
    expect(profRes.exitCode).toBe(EXIT_CODES.OK)
    const profData = JSON.parse(profRes.stdout).data as { email: string; messages_total: number }
    expect(profData.email).toBe('founder@dtcshield.com')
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
    const listRes = await runCli(['growth', 'mail', 'list', '-q', 'from:saashub', '-n', '5', '--label', 'INBOX', ...authFlags])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    const listEnv = JSON.parse(listRes.stdout) as { notices: string[]; data: { count: number; messages: Array<{ id: string; subject: string }> } }
    expect(listEnv.notices).toEqual([])
    expect(listEnv.data.count).toBe(1)
    expect(listEnv.data.messages[0]?.subject).toBe('DTCShield is now listed')

    // 3. mail read positional + --max-chars
    const readRes = await runCli(['growth', 'mail', 'read', 'msg_101', '--max-chars', '25', ...authFlags])
    expect(readRes.exitCode).toBe(EXIT_CODES.OK)
    const readData = JSON.parse(readRes.stdout).data as { id: string; body: string }
    expect(readData.id).toBe('msg_101')
    expect(readData.body).toContain('Congrats! DTCShield is li')
    expect(readData.body).toContain('[truncated]')

    // 4. mail draft with --reply-to
    const draftRes = await runCli([
      'growth', 'mail',
      'draft',
      '--to',
      'hello@saashub.com',
      '--subject',
      'Re: DTCShield is now listed',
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
      'growth', 'mail',
      'send', '--env', 'production',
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
      'growth', 'mail',
      'send', '--env', 'production',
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
      'growth', 'mail',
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
              payload: { headers: [{ name: 'From', value: 'founder@dtcshield.com' }] },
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
              payload: { headers: [{ name: 'From', value: 'founder@dtcshield.com' }] },
            },
          ],
        },
      },
    })
    vi.stubGlobal('fetch', fetchMock)

    const authFlags = ['--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--env', 'production', '--json']

    // 1. growth outreach targets
    const targetsRes = await runCli(
      ['growth', 'outreach', 'targets', '--project', 'dtcshield', ...authFlags],
      { cwd },
    )
    expect(targetsRes.exitCode).toBe(EXIT_CODES.OK)
    const targetsData = JSON.parse(targetsRes.stdout).data as {
      total_found: number
      targets: Array<{ domain: string; suggested_angle: string; utm_preview: string }>
    }
    expect(targetsData.total_found).toBe(4)
    expect(targetsData.targets.map((t) => t.domain)).not.toContain('dtcshield.com')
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
        'dtcshield',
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
        'send', '--env', 'production',
        '--project',
        'dtcshield',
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
    expect(calls.some((c) => c.url.endsWith('/v1/projects/dtcshield/environments/production/distributions'))).toBe(true)

    // 4. Duplicate send blocked
    const dupRes = await runCli(
      [
        'growth',
        'outreach',
        'send', '--env', 'production',
        '--project',
        'dtcshield',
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
        'send', '--env', 'production',
        '--project',
        'dtcshield',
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
        'send', '--env', 'production',
        '--project',
        'dtcshield',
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
        'dtcshield',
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
      ['growth', 'outreach', 'followup', '--env', 'production', '--project', 'dtcshield', '--followup-days', '4', '--json'],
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
        'followup', '--env', 'production',
        '--project',
        'dtcshield',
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
        'dtcshield',
        '--name',
        'DTCShield',
        '--url',
        'https://dtcshield.com',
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
    expect(tplData.template.html_body).toContain('DTCShield')

    // 2. growth email templates (all 4 when --kind omitted)
    const allTplRes = await runCli(['growth', 'email', 'templates', '--project', 'dtcshield', '--json'], { cwd })
    expect(allTplRes.exitCode).toBe(EXIT_CODES.OK)
    const allKinds = (JSON.parse(allTplRes.stdout).data as { templates: Array<{ kind: string }> }).templates.map(
      (t) => t.kind,
    )
    expect(allKinds).toEqual(['welcome', 'activation_nudge', 'export_delivery', 'winback'])

    // 3. growth email subscribers (unprovisioned directory -> setup guidance pointing to @aisaaskit/kit/email)
    const subRes = await runCli(['growth', 'email', 'subscribers', '--project', 'dtcshield', '--json'], { cwd })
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
        'campaign', '--env', 'production',
        '--project',
        'dtcshield',
        '--kind',
        'activation_nudge',
        '--to',
        '@lists/subs.json',
        '--campaign',
        'dec-nudge',
        '--site-url',
        'https://dtcshield.com',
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
        'campaign', '--env', 'production',
        '--project',
        'dtcshield',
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
        'campaign', '--env', 'production',
        '--project',
        'dtcshield',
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
        'campaign', '--env', 'production',
        '--project',
        'dtcshield',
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

// ---------------------------------------------------------------------------
// C03 — one campaign identity shared by text, HTML, preview, ledger & attribution
// ---------------------------------------------------------------------------
describe('C03 email campaign attribution & preview/submit parity', () => {
  const KINDS = ['welcome', 'activation_nudge', 'export_delivery', 'winback'] as const

  function utmCampaigns(text: string): string[] {
    return Array.from(text.matchAll(/utm_campaign=([A-Za-z0-9_-]+)/g)).map((m) => m[1]!)
  }

  it.each(KINDS)('%s: body, HTML, utm_url, ledger and Console attribution share utm_campaign=demo-release; preview equals what is submitted', async (kind) => {
    const cwd = makeTempDir(`aisaas-c03-${kind}-`)
    const { fetchMock, calls } = createMockFetch()
    vi.stubGlobal('fetch', fetchMock)
    const common = [
      'growth', 'email', 'campaign',
      '--project', 'demo',
      '--kind', kind,
      '--to', 'a@example.invalid,A@Example.invalid',
      '--campaign', 'demo-release',
      '--site-url', 'https://demo.example.com',
      '--provider', 'resend',
      '--from', 'hello@demo.example.com',
    ]

    const dry = await runCli([...common, '--env', 'sandbox', '--dry-run', '--json'], { cwd })
    expect(dry.exitCode).toBe(EXIT_CODES.OK)
    const preview = JSON.parse(dry.stdout).data as {
      campaign: string
      utm_url: string
      subject: string
      body: string
      html_body: string | null
      recipients_total: number
      recipients_to_send: string[]
      daily_cap: number
      sent_count: number
    }
    expect(calls).toHaveLength(0)
    expect(preview.sent_count).toBe(0)
    expect(preview.recipients_total).toBe(1)
    expect(preview.recipients_to_send).toEqual(['a@example.invalid'])
    expect(preview.daily_cap).toBe(20)
    expect(preview.campaign).toBe('demo-release')
    expect(utmCampaigns(preview.utm_url)).toEqual(['demo-release'])
    expect(utmCampaigns(preview.body).length).toBeGreaterThan(0)
    expect(new Set(utmCampaigns(preview.body))).toEqual(new Set(['demo-release']))
    expect(preview.html_body).toBeTruthy()
    expect(new Set(utmCampaigns(preview.html_body!))).toEqual(new Set(['demo-release']))

    const live = await runCli([...common, '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--env', 'sandbox', '--json'], { cwd })
    expect(live.exitCode).toBe(EXIT_CODES.OK)
    const sends = calls.filter((c) => c.url === 'https://api.resend.com/emails')
    expect(sends).toHaveLength(1) // local stub only — no real provider was reached
    const submitted = JSON.parse(sends[0]!.bodyText) as { subject: string; text: string; html?: string; to: string | string[] }
    expect(submitted.subject).toBe(preview.subject)
    expect(submitted.text).toBe(preview.body)
    expect(submitted.html).toBe(preview.html_body)

    const ledger = JSON.parse(readFileSync(join(cwd, '.aisaas', 'outreach-ledger.json'), 'utf8')) as OutreachLedger
    expect(ledger.campaign_sends.map((s) => s.campaign)).toEqual(['demo-release'])
    const dist = calls.find((c) => c.url.endsWith('/distributions'))
    expect(dist && (JSON.parse(dist.bodyText) as { utm_campaign?: string }).utm_campaign).toBe('demo-release')

    // Duplicate recipient on a re-run is counted once and not re-sent
    const rerun = await runCli([...common, '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--env', 'sandbox', '--json'], { cwd })
    const rerunData = JSON.parse(rerun.stdout).data as { sent_count: number; skipped_duplicate: string[] }
    expect(rerunData.sent_count).toBe(0)
    expect(rerunData.skipped_duplicate).toEqual(['a@example.invalid'])
    expect(calls.filter((c) => c.url === 'https://api.resend.com/emails')).toHaveLength(1)
  })

  it('rejects an invalid recipient address before any network call', async () => {
    const cwd = makeTempDir('aisaas-c03-invalid-')
    const { fetchMock, calls } = createMockFetch()
    vi.stubGlobal('fetch', fetchMock)
    const res = await runCli(
      ['growth', 'email', 'campaign', '--project', 'demo', '--env', 'sandbox', '--kind', 'welcome', '--to', 'a@example.invalid,not-an-email', '--campaign', 'demo-release', '--dry-run', '--json'],
      { cwd },
    )
    expect(res.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(res.stdout) as { error: { code: string } }).error.code).toBe('INVALID_RECIPIENT_EMAIL')
    expect(calls).toHaveLength(0)

    const mailInvalid = await runCli(
      ['growth', 'mail', 'send', '--env', 'sandbox', '--to', 'not-an-email', '--subject', 'Hi', '--body', 'Body', '--dry-run', '--json'],
      { cwd },
    )
    expect(mailInvalid.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(mailInvalid.stdout) as { error: { code: string } }).error.code).toBe('INVALID_RECIPIENT_EMAIL')
    expect(calls).toHaveLength(0)
  })

  it('surfaces daily_cap, remaining_today, and skipped_daily_cap in dry-run preview; sandbox subscribers guidance never suggests production migration', async () => {
    const cwd = makeTempDir('aisaas-c03-cap-')
    const { fetchMock, calls } = createMockFetch()
    vi.stubGlobal('fetch', fetchMock)

    const dryCap = await runCli(
      [
        'growth', 'email', 'campaign',
        '--project', 'demo',
        '--env', 'sandbox',
        '--kind', 'welcome',
        '--to', 'a@example.invalid,b@example.invalid',
        '--campaign', 'demo-release',
        '--daily-cap', '1',
        '--dry-run',
        '--json',
      ],
      { cwd },
    )
    expect(dryCap.exitCode).toBe(EXIT_CODES.OK)
    const capData = JSON.parse(dryCap.stdout).data as {
      daily_cap: number
      sent_today: number
      remaining_today: number
      recipients_to_send: string[]
      skipped_daily_cap: string[]
      sent_count: number
    }
    expect(capData.daily_cap).toBe(1)
    expect(capData.sent_today).toBe(0)
    expect(capData.remaining_today).toBe(1)
    expect(capData.recipients_to_send).toEqual(['a@example.invalid'])
    expect(capData.skipped_daily_cap).toEqual(['b@example.invalid'])
    expect(capData.sent_count).toBe(0)
    expect(calls).toHaveLength(0)

    const sandboxSub = await runCli(
      ['growth', 'email', 'subscribers', '--project', 'demo', '--env', 'sandbox', '--json'],
      { cwd },
    )
    expect(sandboxSub.exitCode).toBe(EXIT_CODES.OK)
    const steps = (JSON.parse(sandboxSub.stdout).data as { setup_guidance: { next_steps: string[] } }).setup_guidance.next_steps.join('\n')
    expect(steps).toContain('--env sandbox')
    expect(steps).not.toContain('--env production')
  })
})

describe('P0-5 header injection & unified email validation, P0-6 incremental ledger, C03 cross-command quota & preview parity', () => {
  it('P0-5: mail.ts rejects CR/LF/NUL, angle-bracket smuggling, trailing text, empty comma items, and non-strict emails; deduplicates case-insensitively', async () => {
    const cwd = makeTempDir('aisaas-p05-mail-')
    const { fetchMock, calls } = createMockFetch()
    vi.stubGlobal('fetch', fetchMock)

    const badAddresses = [
      '"Alice\r\nBcc: evil@example.com" <a@example.com>',
      'a@example.com\r\nBcc: evil@example.com',
      'a@example.com\n',
      'a@example.com\0',
      'a@example.com,',
      ',a@example.com',
      'a@example.com, ,b@example.com',
      'Alice <a@example.com> <evil@example.com>',
      'Alice <a@example.com> trailing',
      '<>',
      'Alice <a@example.com',
      'a..b@example.com',
      '.a@example.com',
      'a@1.2',
      'a@b.c',
      `${'a'.repeat(65)}@example.com`,
      `${'a'.repeat(60)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(20)}.com`,
    ]

    for (const bad of badAddresses) {
      const res = await runCli(
        ['growth', 'mail', 'send', '--env', 'sandbox', '--to', bad, '--subject', 'Test', '--body', 'Body', '--dry-run', '--json'],
        { cwd },
      )
      expect(res.exitCode, `expected exit 2 for --to=${JSON.stringify(bad)}`).toBe(EXIT_CODES.INVALID_ARGS)
      expect((JSON.parse(res.stdout) as { error: { code: string } }).error.code).toBe('INVALID_RECIPIENT_EMAIL')
    }

    // Valid angle-bracketed addresses deduplicate case-insensitively
    const validRes = await runCli(
      [
        'growth', 'mail', 'send', '--env', 'sandbox',
        '--to', 'Alice <alice@example.com>, "Alice Dup" <ALICE@EXAMPLE.COM>, bob@example.com',
        '--subject', 'Hi',
        '--body', 'Body',
        '--dry-run',
        '--json',
      ],
      { cwd },
    )
    expect(validRes.exitCode).toBe(EXIT_CODES.OK)
    const validData = JSON.parse(validRes.stdout).data as { to: string }
    expect(validData.to).toBe('Alice <alice@example.com>, bob@example.com')
    expect(calls).toHaveLength(0)
  })

  it('P0-5: email-growth rejects CR/LF/NUL in non-@file --to, validates isValidEmailAddress before trim, and strictly validates outreach --cc & campaign --from', async () => {
    const cwd = makeTempDir('aisaas-p05-growth-')
    const { fetchMock, calls } = createMockFetch()
    vi.stubGlobal('fetch', fetchMock)

    expect(isValidEmailAddress('a@example.com\r\n')).toBe(false)
    expect(isValidEmailAddress('\na@example.com')).toBe(false)
    expect(isValidEmailAddress('a@example.com\0')).toBe(false)

    // Non-@file --to containing newline must fail with exit 2 INVALID_RECIPIENT_EMAIL (not split on \n)
    const nlTo = await runCli(
      [
        'growth', 'email', 'campaign', '--env', 'sandbox',
        '--project', 'demo', '--kind', 'welcome',
        '--to', 'a@example.com\nb@example.com',
        '--dry-run', '--json',
      ],
      { cwd },
    )
    expect(nlTo.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect((JSON.parse(nlTo.stdout) as { error: { code: string } }).error.code).toBe('INVALID_RECIPIENT_EMAIL')

    // growth outreach send --cc strict validation
    const badCc = await runCli(
      [
        'growth', 'outreach', 'send', '--env', 'sandbox',
        '--project', 'demo',
        '--to', 'editor@example.com',
        '--cc', 'Evil <a@example.com> <b@example.com>',
        '--dry-run', '--json',
      ],
      { cwd },
    )
    expect(badCc.exitCode).toBe(EXIT_CODES.INVALID_ARGS)

    // growth email campaign --from strict validation (even on --dry-run)
    const badFrom = await runCli(
      [
        'growth', 'email', 'campaign', '--env', 'sandbox',
        '--project', 'demo', '--kind', 'welcome',
        '--to', 'a@example.com',
        '--provider', 'resend',
        '--from', 'Sender <a@example.com>\r\nBcc: evil@example.com',
        '--dry-run', '--json',
      ],
      { cwd },
    )
    expect(badFrom.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(calls).toHaveLength(0)
  })

  it('P0-6: persists ledger incrementally after each sent email in campaign & followup so mid-batch failure never causes duplicate resends', async () => {
    const cwd = makeTempDir('aisaas-p06-ledger-')
    const { fetchMock: baseFetch } = createMockFetch()

    // 1. Campaign batch: 1st send succeeds, 2nd send returns HTTP 500
    let resendAttempts = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === 'https://api.resend.com/emails') {
          resendAttempts += 1
          if (resendAttempts === 2) {
            return new Response(JSON.stringify({ message: 'Transient upstream 500' }), { status: 500 })
          }
          return new Response(JSON.stringify({ id: `re_inc_${resendAttempts}` }), { status: 200 })
        }
        return baseFetch(input, init)
      }),
    )

    const authFlags = ['--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--env', 'sandbox', '--json']
    const firstAttempt = await runCli(
      [
        'growth', 'email', 'campaign',
        '--project', 'demo', '--kind', 'welcome',
        '--to', 'first@example.com,second@example.com',
        '--campaign', 'inc-test',
        '--provider', 'resend',
        '--from', 'hello@demo.example.com',
        ...authFlags,
      ],
      { cwd },
    )
    expect(firstAttempt.exitCode).not.toBe(EXIT_CODES.OK)

    // Ledger MUST already contain first@example.com on disk
    const ledgerPath = join(cwd, '.aisaas', 'outreach-ledger.json')
    expect(existsSync(ledgerPath)).toBe(true)
    const savedAfterFail = JSON.parse(readFileSync(ledgerPath, 'utf8')) as OutreachLedger
    expect(savedAfterFail.campaign_sends.map((s) => s.to)).toEqual(['first@example.com'])

    // Retry sends ONLY second@example.com and skips first@example.com as duplicate
    const retryAttempt = await runCli(
      [
        'growth', 'email', 'campaign',
        '--project', 'demo', '--kind', 'welcome',
        '--to', 'first@example.com,second@example.com',
        '--campaign', 'inc-test',
        '--provider', 'resend',
        '--from', 'hello@demo.example.com',
        ...authFlags,
      ],
      { cwd },
    )
    expect(retryAttempt.exitCode).toBe(EXIT_CODES.OK)
    const retryData = JSON.parse(retryAttempt.stdout).data as {
      sent_count: number
      skipped_duplicate: string[]
      delivered: Array<{ to: string }>
    }
    expect(retryData.skipped_duplicate).toEqual(['first@example.com'])
    expect(retryData.sent_count).toBe(1)
    expect(retryData.delivered.map((d) => d.to)).toEqual(['second@example.com'])

    // 2. Followup batch: 2 due entries, 2nd Gmail send fails -> 1st followup is already persisted
    const fuCwd = makeTempDir('aisaas-p06-fu-')
    const fuLedgerPath = join(fuCwd, '.aisaas', 'outreach-ledger.json')
    mkdirSync(join(fuCwd, '.aisaas'), { recursive: true })
    const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString()
    const seedLedger: OutreachLedger = {
      version: 1,
      entries: [
        {
          id: 'out_1',
          project_id: 'demo',
          to: 'one@example.com',
          domain: 'example.com',
          campaign: 'c1',
          angle: 'geo_citation',
          subject: 'Hello 1',
          thread_id: 'thr_1',
          message_id: 'msg_sent_1',
          status: 'due_for_followup',
          sent_at: sixDaysAgo,
          followups: 0,
        },
        {
          id: 'out_2',
          project_id: 'demo',
          to: 'two@example.com',
          domain: 'example.com',
          campaign: 'c1',
          angle: 'geo_citation',
          subject: 'Hello 2',
          thread_id: 'thr_2',
          message_id: 'msg_sent_2',
          status: 'due_for_followup',
          sent_at: sixDaysAgo,
          followups: 0,
        },
      ],
      campaign_sends: [],
    }
    writeFileSync(fuLedgerPath, JSON.stringify(seedLedger, null, 2), 'utf8')

    let gmailSendAttempts = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') {
          gmailSendAttempts += 1
          if (gmailSendAttempts === 2) {
            return new Response(JSON.stringify({ error: { message: 'Gmail 500' } }), { status: 500 })
          }
          return new Response(
            JSON.stringify({ id: `msg_fu_${gmailSendAttempts}`, threadId: `thr_${gmailSendAttempts}`, labelIds: ['SENT'] }),
            { status: 200 },
          )
        }
        return baseFetch(input, init)
      }),
    )

    const fuFail = await runCli(
      ['growth', 'outreach', 'followup', '--project', 'demo', '--send', '--followup-days', '4', ...authFlags],
      { cwd: fuCwd },
    )
    expect(fuFail.exitCode).not.toBe(EXIT_CODES.OK)

    const fuAfterFail = JSON.parse(readFileSync(fuLedgerPath, 'utf8')) as OutreachLedger
    expect(fuAfterFail.entries[0]?.followups).toBe(1)
    expect(fuAfterFail.entries[0]?.last_followup_at).toBeTruthy()
    expect(fuAfterFail.entries[1]?.followups).toBe(0)
  })

  it('C03: shares Gmail daily cap symmetrically with outreach, returns html_body=null for Gmail dry-run, appends target utm_campaign even when custom body has another utm_source, and includes --env in all 4 examples', async () => {
    const cwd = makeTempDir('aisaas-c03-r2-')
    const { fetchMock } = createMockFetch()
    vi.stubGlobal('fetch', fetchMock)
    const authFlags = ['--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--env', 'sandbox', '--json']

    // 1. Gmail campaign dry-run has html_body === null
    const gmailDry = await runCli(
      [
        'growth', 'email', 'campaign', '--env', 'sandbox',
        '--project', 'demo', '--kind', 'welcome',
        '--provider', 'gmail',
        '--to', 'u1@example.com',
        '--campaign', 'camp-a',
        '--dry-run', '--json',
      ],
      { cwd },
    )
    expect(gmailDry.exitCode).toBe(EXIT_CODES.OK)
    expect((JSON.parse(gmailDry.stdout).data as { html_body: string | null }).html_body).toBeNull()

    // 2. Custom body with other utm_source=blog&utm_campaign=old still gets target utm_campaign appended
    const customBodyDry = await runCli(
      [
        'growth', 'email', 'campaign', '--env', 'sandbox',
        '--project', 'demo', '--kind', 'newsletter',
        '--provider', 'gmail',
        '--to', 'u1@example.com',
        '--subject', 'Update',
        '--body', 'Read more at https://demo.example.com/blog?utm_source=blog&utm_campaign=old-promo',
        '--campaign', 'target-camp',
        '--site-url', 'https://demo.example.com',
        '--dry-run', '--json',
      ],
      { cwd },
    )
    expect(customBodyDry.exitCode).toBe(EXIT_CODES.OK)
    const customBodyData = JSON.parse(customBodyDry.stdout).data as { body: string }
    expect(customBodyData.body).toContain('utm_campaign=target-camp')

    // 3. Send 1 email via Gmail campaign -> consumes shared Gmail daily cap for outreach send
    const sendGmailCmp = await runCli(
      [
        'growth', 'email', 'campaign',
        '--project', 'demo', '--kind', 'welcome',
        '--provider', 'gmail',
        '--to', 'u1@example.com',
        '--campaign', 'camp-a',
        '--daily-cap', '1',
        ...authFlags,
      ],
      { cwd },
    )
    expect(sendGmailCmp.exitCode).toBe(EXIT_CODES.OK)

    const outreachBlocked = await runCli(
      [
        'growth', 'outreach', 'send',
        '--project', 'demo',
        '--to', 'editor@example.com',
        '--campaign', 'out-a',
        '--daily-cap', '1',
        ...authFlags,
      ],
      { cwd },
    )
    expect(outreachBlocked.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect((JSON.parse(outreachBlocked.stdout) as { error: { code: string } }).error.code).toBe(
      'OUTREACH_DAILY_CAP_REACHED',
    )

    // 4. All 4 A03-affected command examples contain explicit --env
    for (const cmdId of [
      'growth.mail.send',
      'growth.outreach.send',
      'growth.outreach.followup',
      'growth.email.campaign',
    ]) {
      const schemaRes = await runCli(['schema', cmdId, '--json'], { cwd })
      expect(schemaRes.exitCode).toBe(EXIT_CODES.OK)
      const examples = (JSON.parse(schemaRes.stdout).data as { command: { examples: string[] } }).command.examples
      expect(examples.length).toBeGreaterThan(0)
      for (const ex of examples) {
        expect(ex, `${cmdId} example missing --env: ${ex}`).toMatch(/--env\s+(?:sandbox|production)\b/)
      }
    }
  })
})
