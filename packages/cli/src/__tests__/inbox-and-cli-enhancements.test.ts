import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  analyzePromotionGap,
  auditProjectSeoGeo,
  classifyInboundEmail,
  handleMcpRpcMessage,
  resolvePromoteAppContext,
  runCli,
  triageInboundEmails,
  type InboundEmailInput,
} from '../index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'aisaas-inbox-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const SAMPLE_EMAILS: InboundEmailInput[] = [
  {
    id: 'msg-refund',
    from: 'Renee Tian <customer@gmail.com>',
    to: 'support@anglecue.app',
    subject: 'Request for Full Refund – AngleCue Pro Subscription',
    body: 'I recently purchased the AngleCue Pro subscription for $19/month but still hit the 5-video daily limit.',
  },
  {
    id: 'msg-saashub-verify',
    from: 'SaaSHub Verifications <system@saashub.com>',
    to: 'support@dtcshield.com',
    subject: 'DTCShield verification @ SaaSHub',
    body: 'Verify DTCShield at https://www.saashub.com/verifications/abc/confirm',
  },
  {
    id: 'msg-mcptry',
    from: 'mcptry <hello@updates.mcptry.com>',
    to: 'support@dtcshield.com',
    subject: 'DTCShield is listed on mcptry (score 83/100)',
    body: 'Listing: https://mcptry.com/servers/com.dtcshield/compliance Claim it here: https://mcptry.com/claim/com.dtcshield/compliance',
  },
  {
    id: 'msg-gsc-robots',
    from: 'Google Search Console Team <sc-noreply@google.com>',
    to: 'convee.cn@gmail.com',
    subject: '新原因导致网站 anglecue.app 上的网页无法被编入索引',
    body: '已被 robots.txt 屏蔽',
  },
  {
    id: 'msg-soldtrack',
    from: 'Junior | SoldTrack <contact@soldtrack.io>',
    to: 'support@anglecue.app',
    subject: 'Re: SoldTrack for your list of TikTok Shop tools',
    body: 'Happy to send you a free Pro access to test it before deciding whether it fits your comparison. If you would rather not hear from me, reply "stop".',
  },
  {
    id: 'msg-paddle-test',
    from: 'Paddle <help@paddle.com>',
    to: 'convee.cn@gmail.com',
    subject: '[TEST]-订阅已确认',
    body: 'Sandbox subscription test',
  },
  {
    id: 'msg-reddit',
    from: 'Reddit <noreply@redditmail.com>',
    to: 'support@anglecue.app',
    subject: '"Absolutely terrified"',
    body: 'Daily digest for u/AngleCueApp',
  },
  {
    id: 'msg-cn-scam',
    from: 'Peter Wang <peter.wang@ygweb.com.cn>',
    to: 'support@anglecue.app',
    subject: 'anglecue',
    body: 'Shangmao Holdings Ltd requested anglecue as their internet keyword and China (CN) domain names.',
  },
  {
    id: 'msg-ph-pitch',
    from: 'Upvotes @ LaunchPact <ammar@launchpact.io>',
    to: 'support@anglecue.app',
    subject: '129 founders could upvote AngleCue today',
    body: 'Boost your Product Hunt upvotes now.',
  },
]

describe('ops inbox triage, expanded catalog, GitHub issue sync, and robots.txt policy guard', () => {
  it('classifies real-world inbound emails accurately across all 6 buckets and generates actionable recommendations', () => {
    const report = triageInboundEmails(SAMPLE_EMAILS, {
      projectId: 'anglecue',
      source: 'file',
    })

    expect(report.total_scanned).toBe(SAMPLE_EMAILS.length)
    expect(report.counts).toEqual({
      customer_support: 1,
      directory_status: 2,
      seo_alert: 1,
      partnership_lead: 1,
      payment_infra: 1,
      noise_or_pitch: 3,
    })

    expect(classifyInboundEmail(SAMPLE_EMAILS[0]).priority).toBe('P1')
    expect(classifyInboundEmail(SAMPLE_EMAILS[1]).directory_signal?.needs_verification).toBe(true)
    expect(classifyInboundEmail(SAMPLE_EMAILS[1]).directory_signal?.action_url).toContain(
      'saashub.com/verifications/abc/confirm',
    )
    expect(classifyInboundEmail(SAMPLE_EMAILS[2]).directory_signal?.detected_status).toBe('live')
    expect(classifyInboundEmail(SAMPLE_EMAILS[5]).is_test).toBe(true)

    expect(report.recommended_distribution_updates.map((u) => u.target_name)).toEqual([
      'SaaSHub',
      'mcptry',
    ])
    expect(report.recommended_tickets.map((t) => t.email_id).sort()).toEqual([
      'msg-gsc-robots',
      'msg-mcptry',
      'msg-refund',
      'msg-saashub-verify',
      'msg-soldtrack',
    ])
  })

  it('runs `ops inbox triage --source file --apply` end-to-end with idempotent Control Plane sync and MCP exposure', async () => {
    const dir = makeTempDir('aisaas-inbox-cli-')
    const emailsPath = join(dir, 'emails.json')
    writeFileSync(emailsPath, JSON.stringify(SAMPLE_EMAILS, null, 2), 'utf8')

    // 1. Read-only MCP exposure
    const mcpRes = await handleMcpRpcMessage(
      {
        jsonrpc: '2.0',
        id: 88,
        method: 'tools/call',
        params: {
          name: 'aisaas_ops_inbox_triage',
          arguments: { project: 'anglecue', source: 'file', file: emailsPath },
        },
      },
      { cwd: dir, runCliFn: runCli },
    )
    const mcpResult = mcpRes?.result as { isError: boolean; content: Array<{ text: string }> }
    expect(mcpResult.isError).toBe(false)
    const mcpPayload = JSON.parse(mcpResult.content[0].text) as {
      data: { counts: { customer_support: number; noise_or_pitch: number } }
    }
    expect(mcpPayload.data.counts.customer_support).toBe(1)
    expect(mcpPayload.data.counts.noise_or_pitch).toBe(3)

    // 2. --apply against mock Control Plane (verifies duplicate ticket skip + distribution upsert)
    const postedDists: Array<Record<string, unknown>> = []
    const postedTickets: Array<Record<string, unknown>> = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', () => {
        res.setHeader('content-type', 'application/json')
        if (req.method === 'GET' && req.url?.includes('/distributions')) {
          res.end(
            JSON.stringify({
              assets: [
                {
                  asset_id: 'dist-saashub-1',
                  title: 'SaaSHub',
                  status: 'live',
                  url: 'https://www.saashub.com/anglecue',
                },
              ],
            }),
          )
        } else if (req.method === 'POST' && req.url?.includes('/distributions')) {
          postedDists.push(JSON.parse(body))
          res.end(JSON.stringify({ ok: true }))
        } else if (req.method === 'GET' && req.url?.includes('/tickets')) {
          res.end(
            JSON.stringify({
              tickets: [
                {
                  ticket_id: 'TK-existing',
                  status: 'backlog',
                  title: 'Existing refund ticket',
                  description: 'Already tracked msg-refund',
                },
              ],
            }),
          )
        } else if (req.method === 'POST' && req.url?.includes('/tickets')) {
          postedTickets.push(JSON.parse(body))
          res.end(JSON.stringify({ ticket_id: `TK-new-${postedTickets.length}` }))
        } else {
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'not_found' }))
        }
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const addr = server.address() as { port: number }
    try {
      const cliRes = await runCli([
        'ops',
        'inbox',
        'triage',
        '--project',
        'anglecue',
        '--source',
        'file',
        '--file',
        emailsPath,
        '--env',
        'production',
        '--apply',
        '--allow-insecure-http',
        '--url',
        `http://127.0.0.1:${addr.port}`,
        '--token',
        'test-token',
        '--json',
      ])
      expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(cliRes.stdout).data as {
        applied: {
          distributions_upserted: number
          tickets_created: number
          tickets_skipped_duplicate: number
        }
      }
      // SaaSHub already live -> not downgraded; mcptry inserted
      expect(data.applied.distributions_upserted).toBe(1)
      expect(postedDists[0].target_name).toBe('mcptry')
      // msg-refund matched existing ticket fingerprint -> skipped; other 4 created
      expect(data.applied.tickets_skipped_duplicate).toBe(1)
      expect(data.applied.tickets_created).toBe(4)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('includes expanded 2026 launchpads and MCP registries in promote gap', async () => {
    const app = resolvePromoteAppContext({
      appId: 'mcpdemo',
      explicitUrl: 'https://mcpdemo.app',
      explicitSiteType: 'ai_tool',
    })
    const gap = await analyzePromotionGap({
      app: { ...app, has_mcp: true },
      existingAssets: [
        { channel: 'directory', target_name: 'PulseMCP', url: 'https://www.pulsemcp.com/servers/mcpdemo', status: 'live' },
        { channel: 'community', target_name: 'Peerlist Launchpad', url: 'https://peerlist.io/launchpad', status: 'submitted' },
      ],
    })
    const matchedIds = gap.matched_targets.map((t) => t.id)
    const missingIds = gap.missing_targets.map((t) => t.id)
    expect(matchedIds).toContain('pulsemcp')
    expect(matchedIds).toContain('peerlist')
    expect(missingIds).toContain('microlaunch')
    expect(missingIds).toContain('devhunt')
    expect(missingIds).toContain('smithery')
    expect(missingIds).toContain('mcpso')
  })

  it('flags full-site Disallow: / in robots.txt during qa seo audit while passing normal robots.txt', () => {
    const blockedDir = makeTempDir('aisaas-robots-block-')
    mkdirSync(join(blockedDir, 'public'), { recursive: true })
    mkdirSync(join(blockedDir, 'src', 'pages'), { recursive: true })
    writeFileSync(join(blockedDir, 'public', 'robots.txt'), 'User-agent: *\nDisallow: /\n', 'utf8')
    writeFileSync(join(blockedDir, 'public', 'llms.txt'), '# Demo\n', 'utf8')
    writeFileSync(join(blockedDir, 'public', 'sitemap.xml'), '<urlset></urlset>', 'utf8')
    writeFileSync(join(blockedDir, 'src', 'pages', 'index.astro'), '<h1>Hello</h1>', 'utf8')

    const blockedReport = auditProjectSeoGeo(blockedDir)
    const robotsCheckBlocked = blockedReport.checks.find((c) => c.id === 'seo.robots_policy')
    expect(robotsCheckBlocked).toBeDefined()
    expect(robotsCheckBlocked?.passed).toBe(false)

    writeFileSync(
      join(blockedDir, 'public', 'robots.txt'),
      'User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: https://example.com/sitemap.xml\n',
      'utf8',
    )
    const okReport = auditProjectSeoGeo(blockedDir)
    const robotsCheckOk = okReport.checks.find((c) => c.id === 'seo.robots_policy')
    expect(robotsCheckOk?.passed).toBe(true)
    expect(robotsCheckOk?.details?.has_sitemap_directive).toBe(true)
  })

  it('syncs GitHub issue-based directory submissions (e.g. awesome-mcp-servers issues) in growth distribution sync-prs', async () => {
    const origFetch = globalThis.fetch
    const postedUpdates: Array<Record<string, unknown>> = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => {
        body += c
      })
      req.on('end', () => {
        res.setHeader('content-type', 'application/json')
        if (req.method === 'GET' && req.url?.includes('/distributions')) {
          res.end(
            JSON.stringify({
              assets: [
                {
                  asset_id: 'dist-gh-issue-1',
                  kind: 'github_pr',
                  channel: 'github_pr',
                  title: 'TensorBlock/awesome-mcp-servers #10155',
                  url: 'https://github.com/TensorBlock/awesome-mcp-servers/issues/10155',
                  status: 'submitted',
                },
              ],
            }),
          )
        } else if (req.method === 'POST' && req.url?.includes('/distributions')) {
          postedUpdates.push(JSON.parse(body))
          res.end(JSON.stringify({ ok: true }))
        } else {
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'not_found' }))
        }
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const addr = server.address() as { port: number }
    const consoleUrl = `http://127.0.0.1:${addr.port}`

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('api.github.com/repos/TensorBlock/awesome-mcp-servers/issues/10155')) {
        return new Response(
          JSON.stringify({ state: 'closed', state_reason: 'completed', comments: 0 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return origFetch(input, init)
    }) as typeof fetch

    try {
      const cliRes = await runCli([
        'growth',
        'distribution',
        'sync-prs',
        '--project',
        'anglecue',
        '--env',
        'production',
        '--apply',
        '--allow-insecure-http',
        '--url',
        consoleUrl,
        '--token',
        'test-tok',
        '--json',
      ])
      expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(cliRes.stdout).data as {
        drift_count: number
        updated_count: number
        prs: Array<{ github_state: string; expected_status: string; updated: boolean }>
      }
      expect(data.drift_count).toBe(1)
      expect(data.updated_count).toBe(1)
      expect(data.prs[0].github_state).toBe('completed')
      expect(data.prs[0].expected_status).toBe('live')
      expect(postedUpdates[0].asset_id).toBe('dist-gh-issue-1')
      expect(postedUpdates[0].status).toBe('live')
    } finally {
      globalThis.fetch = origFetch
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
