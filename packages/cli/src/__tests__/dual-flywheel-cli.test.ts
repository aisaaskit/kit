import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES, RECONCILING_REQUIRED } from '@aisaaskit/contracts'
import {
  buildContentFunnelRoiReport,
  buildPromoteMediaFfmpegCommands,
  buildTrackedUrl,
  classifyRadarPostType,
  computePromotionRoi,
  generatePromotionKit,
  listOutreachEntriesFromConsole,
  runCli,
  scanMediaArtifactLeaks,
  syncOutreachEntryToConsole,
} from '../index.js'
import {
  attachFlywheelDiagnostics,
  computeD7D13ReturnRateFromEvents,
  computeSampleVsOwnInputSplitFromEvents,
} from '../services/growth/index.js'
import {
  ACTION_PAIN_KEYWORDS,
  buildUpworkAndActionDorkQueries,
  buildUs4KeywordKdSummary,
  classifyDeliveryFit,
} from '../services/discover/index.js'
import { readOutreachLedger, type OutreachLedgerEntry } from '../services/growth/outreach-ledger.js'

const CONSOLE_URL = 'https://console.dual-flywheel.test'
const CONSOLE_TOKEN = 'tok_dual_flywheel_test_123'

const tempDirs: string[] = []
const savedEnv: Record<string, string | undefined> = {}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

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
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('1. Flywheel metrics: 2a vs 2b trial_split and NON_RETURN_EMAIL_EVENTS exclusion', () => {
  it('computes 2a sample_viewed vs 2b own_input_preview_done split and attaches trial_split without breaking existing fields', () => {
    const events = [
      // 2a via SAMPLE_VIEW_EVENTS
      { visitor_id: 'v1', event_name: 'sample_viewed', occurred_at: '2026-12-20T00:00:00Z' },
      // 2a via props.is_sample === true (even if event_name is tool_generated)
      {
        visitor_id: 'v2',
        event_name: 'tool_generated',
        occurred_at: '2026-12-20T01:00:00Z',
        props: { is_sample: true },
      },
      // 2a via props.input_mode === 'sample'
      {
        visitor_id: 'v3',
        event_name: 'own_input_preview_done',
        occurred_at: '2026-12-20T02:00:00Z',
        props: { input_mode: 'sample' },
      },
      // 2a via demo_viewed
      { visitor_id: 'v4', event_name: 'demo_viewed', occurred_at: '2026-12-20T03:00:00Z' },
      // 2b real non-sample own input
      {
        visitor_id: 'v1',
        event_name: 'own_input_preview_done',
        occurred_at: '2026-12-20T00:05:00Z',
        props: { input_mode: 'own' },
      },
      { visitor_id: 'v2', event_name: 'tool_generated', occurred_at: '2026-12-20T01:05:00Z' },
      // Excluded QA/bot/internal & passive emails
      { visitor_id: 'qa1', event_name: 'sample_viewed', occurred_at: '2026-12-20T04:00:00Z', is_qa: true },
      { visitor_id: 'bot1', event_name: 'own_input_preview_done', occurred_at: '2026-12-20T04:00:00Z', traffic: 'bot' },
      { visitor_id: 'v5', event_name: 'email_sent', occurred_at: '2026-12-20T04:00:00Z' },
    ]

    const split = computeSampleVsOwnInputSplitFromEvents(events)
    expect(split).toEqual({
      sample_viewed_visitors: 4,
      own_input_preview_visitors: 2,
      sample_to_own_input_rate: 0.5,
      sample_to_own_input_rate_pct: 50,
      status: 'measured',
    })

    const attached = attachFlywheelDiagnostics(
      {
        project_id: 'demo',
        first_value_rate: 0.4,
        events,
      },
      { projectId: 'demo', asOf: '2026-12-28T00:00:00Z' },
    )
    expect(attached.first_value_rate).toBe(0.4)
    expect(attached.trial_split).toEqual(split)
    expect(attached.d7_d13_return_rate).toBeDefined()
    expect(attached.peer_share_conversion).toBeDefined()
    expect(attached.retention_stop_loss).toBeDefined()
  })

  it('explicitly ignores NON_RETURN_EMAIL_EVENTS in computeD7D13ReturnRateFromEvents even when passed custom valueEvents', () => {
    const events = [
      { visitor_id: 'v1', event_name: 'own_input_preview_done', occurred_at: '2026-12-10T00:00:00Z' },
      { visitor_id: 'v1', event_name: 'email_sent', occurred_at: '2026-12-18T00:00:00Z' },
      { visitor_id: 'v1', event_name: 'email_delivered', occurred_at: '2026-12-18T00:01:00Z' },
      { visitor_id: 'v1', event_name: 'lifecycle_email_sent', occurred_at: '2026-12-19T00:00:00Z' },
      { visitor_id: 'v2', event_name: 'own_input_preview_done', occurred_at: '2026-12-10T00:00:00Z' },
      { visitor_id: 'v2', event_name: 'export_copied', occurred_at: '2026-12-18T00:00:00Z' },
    ]

    const res = computeD7D13ReturnRateFromEvents(events, {
      asOf: '2026-12-28T00:00:00Z',
      valueEvents: [
        'own_input_preview_done',
        'export_copied',
        'email_sent',
        'email_delivered',
        'lifecycle_email_sent',
      ],
    })
    expect(res.matured_activated_visitors).toBe(2)
    expect(res.returned_visitors).toBe(1) // v2 only; v1's email events ignored!
    expect(res.rate).toBe(0.5)
  })
})

describe('2a. growth distribution dual-flywheel upgrades', () => {
  it('supports extended kind/status/attribution fields on add and all 5 new subcommands', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const method = (init?.method ?? 'GET').toUpperCase()
        const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : null
        calls.push({ method, path: `${url.pathname}${url.search}`, body })

        if (url.pathname.endsWith('/distributions') && method === 'POST') {
          return Response.json({ asset_id: 'dist_new_1', status: body.status, kind: body.kind })
        }
        if (url.pathname.endsWith('/distributions') && method === 'GET') {
          return Response.json({ total: 2, assets: [{ asset_id: 'dist_new_1', status: 'retired' }] })
        }
        if (url.pathname.endsWith('/distributions/dist_new_1/retire')) {
          return Response.json({ asset_id: 'dist_new_1', status: body.status, superseded_by: body.superseded_by })
        }
        if (url.pathname.endsWith('/distributions/dist_new_1/reconcile')) {
          return Response.json({
            asset_id: 'dist_new_1',
            remote_applied: body.remote_applied,
            live_url: body.live_url ?? null,
            external_post_id: body.external_post_id ?? null,
          })
        }
        if (url.pathname.endsWith('/content-funnel')) {
          return Response.json({ window_days: 28, items: [] })
        }
        if (url.pathname.endsWith('/distributions/verify-directories')) {
          return Response.json({ verified_count: 3, results: [] })
        }
        if (url.pathname.endsWith('/wake-leads')) {
          return Response.json({ leads: [{ lead_id: 'lead_wake_1' }] })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    // 1. add with extended kind, status, parent-asset-id, placement, external-post-id, remote-applied
    const addRes = await runCli([
      'growth', 'distribution', 'add',
      '--project', 'demo', '--env', 'production',
      '--channel', 'x', '--kind', 'social_post', '--status', 'reconciling',
      '--target-name', 'Launch Thread #1',
      '--parent-asset-id', 'dist_parent_0',
      '--placement', 'reply_x_1',
      '--external-post-id', 'tweet_999',
      '--remote-applied', 'unknown',
      '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(addRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/v1/projects/demo/environments/production/distributions',
      body: {
        kind: 'social_post',
        status: 'reconciling',
        parent_asset_id: 'dist_parent_0',
        placement: 'reply_x_1',
        external_post_id: 'tweet_999',
        remote_applied: 'unknown',
      },
    })

    // 2. list --include-retired
    const listRes = await runCli([
      'growth', 'distribution', 'list',
      '--project', 'demo', '--env', 'production', '--include-retired',
      '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[1].path).toBe('/v1/projects/demo/environments/production/distributions?include_retired=true')

    // 3. retire
    const retireRes = await runCli([
      'growth', 'distribution', 'retire', 'dist_new_1',
      '--project', 'demo', '--env', 'production',
      '--superseded-by', 'dist_v2', '--reason', 'Replaced by v2', '--status', 'deferred',
      '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(retireRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[2]).toMatchObject({
      method: 'POST',
      path: '/v1/projects/demo/environments/production/distributions/dist_new_1/retire',
      body: {
        status: 'deferred',
        superseded_by: 'dist_v2',
        retire_reason: 'Replaced by v2',
      },
    })

    // 4. reconcile (with --url as live_url when Console URL is configured via env!)
    setTempEnv('AISAAS_CONSOLE_URL', CONSOLE_URL)
    setTempEnv('AISAAS_CONSOLE_TOKEN', CONSOLE_TOKEN)
    const reconcileRes = await runCli([
      'growth', 'distribution', 'reconcile', 'dist_new_1',
      '--project', 'demo', '--env', 'production',
      '--remote-applied', 'yes',
      '--url', 'https://x.com/founder/status/123456',
      '--external-post-id', '123456',
      '--notes', 'Verified live in browser',
      '--json',
    ])
    expect(reconcileRes.exitCode).toBe(EXIT_CODES.OK)
    const reconcileEnv = CliEnvelopeSchema.parse(JSON.parse(reconcileRes.stdout))
    expect(reconcileEnv.execution?.remote_applied).toBe(true)
    expect(calls[3]).toMatchObject({
      method: 'POST',
      path: '/v1/projects/demo/environments/production/distributions/dist_new_1/reconcile',
      body: {
        remote_applied: 'yes',
        live_url: 'https://x.com/founder/status/123456',
        external_post_id: '123456',
        notes: 'Verified live in browser',
      },
    })

    // reconcile unknown -> execution.remote_applied === null
    const reconcileUnknownRes = await runCli([
      'growth', 'distribution', 'reconcile', 'dist_new_1',
      '--project', 'demo', '--env', 'production',
      '--remote-applied', 'unknown', '--json',
    ])
    expect(reconcileUnknownRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(reconcileUnknownRes.stdout).execution.remote_applied).toBeNull()

    // 5. content-funnel
    const cfRes = await runCli([
      'growth', 'distribution', 'content-funnel',
      '--project', 'demo', '--days', '28', '--include-retired', '--json',
    ])
    expect(cfRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[5].path).toBe('/v1/projects/demo/environments/production/content-funnel?days=28&include_retired=true')

    // 6. verify-directories
    const verifyRes = await runCli([
      'growth', 'distribution', 'verify-directories',
      '--project', 'demo', '--env', 'production', '--json',
    ])
    expect(verifyRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[6]).toMatchObject({
      method: 'POST',
      path: '/v1/projects/demo/environments/production/distributions/verify-directories',
    })

    // 7. wake-leads
    const wakeRes = await runCli([
      'growth', 'distribution', 'wake-leads',
      '--project', 'demo', '--env', 'production', '--json',
    ])
    expect(wakeRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[7]).toMatchObject({
      method: 'GET',
      path: '/v1/projects/demo/environments/production/wake-leads',
    })
  })
})

describe('2b. promote kit (--register, X cold-start, github_rules_repo), radar (--save-leads), roi (content-funnel + <30 guard), and media studio', () => {
  it('buildTrackedUrl supports ak_pl placement preserving underscores and kit --register injects utm_content + ak_pl', async () => {
    const tracked = buildTrackedUrl('https://tool.example.com', {
      source: 'reddit',
      medium: 'community',
      campaign: 'q1-launch',
      content: 'dist_abc_123',
      placement: 'reply_lead_42',
    })
    expect(tracked).toContain('utm_content=dist_abc_123')
    expect(tracked).toContain('ak_pl=reply_lead_42')

    const preheatTracked = buildTrackedUrl('https://aisaaskit.app/early-access/webhooklab', {
      source: 'github',
      medium: 'community',
      campaign: 'preheat',
      content: 'dist-7ca2b1624ed1',
      placement: 'reply_lead-1',
    })
    expect(preheatTracked).toContain('https://aisaaskit.app/early-access/webhooklab?')
    expect(preheatTracked).toContain('utm_content=dist-7ca2b1624ed1')
    expect(preheatTracked).toContain('ak_pl=reply_lead-1')

    const dir = makeTempDir('aisaas-kit-reg-')
    writeFileSync(
      join(dir, 'aisaas.json'),
      JSON.stringify({
        project_id: 'payoutcheck',
        name: 'PayoutCheck',
        domain: 'payoutcheck.com',
        site_type: 'tool',
        description: 'Zero-login Shopify payout CSV reconciler for weekly Monday close.',
      }),
      'utf8',
    )

    let counter = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/distributions') && init?.method === 'POST') {
          counter += 1
          const body = JSON.parse(String(init.body))
          return Response.json({ asset_id: `dist_${body.channel}_${counter}`, status: 'draft' })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const kitRes = await runCli([
      'growth', 'promote', 'kit',
      '--dir', dir, '--register', '--env', 'production',
      '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(kitRes.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(kitRes.stdout).data as ReturnType<typeof generatePromotionKit> & {
      registered: boolean
      registered_assets: Array<{ channel: string; asset_id: string }>
    }

    expect(data.registered).toBe(true)
    expect(data.registered_assets.length).toBe(7)
    expect(data.utm_links.x).toContain('utm_content=dist_x_')
    expect(data.utm_links.x).toContain('ak_pl=social_x_post')
    expect(data.utm_links.x_reply_1).toContain('utm_content=dist_x_')
    expect(data.utm_links.x_reply_1).toContain('ak_pl=reply_x_1')
    expect(data.utm_links.github_rules_repo).toContain('utm_content=dist_github_rules_repo_')
    expect(data.utm_links.github_rules_repo).toContain('ak_pl=readme_rules_cta')
    expect(data.utm_links.youtube).toContain('utm_source=youtube')
    expect(data.utm_links.youtube).toContain('utm_content=dist_youtube_')
    expect(data.utm_links.youtube).toContain('ak_pl=sched_youtube')

    // X cold-start template: 0-link main post + Reply #1/#2 with UTM + ak_pl
    const xThread = data.assets.x_thread as {
      cold_start_template: {
        main_post: { has_external_link: boolean; within_280: boolean; text: string }
        reply_1: { tracked_url: string; within_280: boolean; text: string }
        reply_2: { tracked_url: string; within_280: boolean; text: string }
      }
    }
    expect(xThread.cold_start_template.main_post.has_external_link).toBe(false)
    expect(xThread.cold_start_template.main_post.text).not.toMatch(/https?:\/\//i)
    expect(xThread.cold_start_template.main_post.within_280).toBe(true)
    expect(xThread.cold_start_template.reply_1.tracked_url).toContain('ak_pl=reply_x_1')
    expect(xThread.cold_start_template.reply_1.within_280).toBe(true)
    expect(xThread.cold_start_template.reply_2.tracked_url).toContain('ak_pl=reply_x_2')
    expect(xThread.cold_start_template.reply_2.within_280).toBe(true)

    // github_rules_repo open-source rules repository template
    const rulesRepo = data.assets.github_rules_repo as {
      kind: string
      repo_name: string
      tracked_url: string
      readme_template: string
    }
    expect(rulesRepo.kind).toBe('github_rules_repo')
    expect(rulesRepo.repo_name).toBe('payoutcheck-rules')
    expect(rulesRepo.readme_template).toContain(rulesRepo.tracked_url)
  })

  it('growth promote radar --save-leads filters out self_promo and pre-2024 posts and injects ak_pl=reply_<lead_id>', async () => {
    expect(classifyRadarPostType({ title: 'Show HN: I built a payout tool' })).toBe('self_promo')
    expect(classifyRadarPostType({ title: 'Looking for an alternative to manual payout checks?' })).toBe('switching_intent')

    const savedLeadBodies: Array<Record<string, unknown>> = []
    let leadSeq = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('hn.algolia.com')) {
          return Response.json({
            hits: [
              {
                objectID: '201',
                title: 'Looking for an alternative to manual Shopify payout reconciliation?',
                points: 35,
                num_comments: 4,
                created_at: '2026-12-20T12:00:00.000Z',
              },
              {
                objectID: '202',
                title: 'Show HN: My Shopify payout reconciliation app',
                points: 50,
                num_comments: 8,
                created_at: '2026-12-21T12:00:00.000Z',
              },
              {
                objectID: '203',
                title: 'How do I automate Shopify payout reconciliation every week?',
                points: 20,
                num_comments: 3,
                created_at: '2023-06-15T12:00:00.000Z',
              },
            ],
          })
        }
        if (url === `${CONSOLE_URL}/v1/control/leads` && init?.method === 'POST') {
          leadSeq += 1
          const body = JSON.parse(String(init.body)) as Record<string, unknown>
          savedLeadBodies.push(body)
          return Response.json({
            ok: true,
            accepted: [{ lead_id: `lead_${leadSeq}` }],
            rejected: [],
            counts: { accepted: 1, rejected: 0 },
          })
        }
        return Response.json({ items: [], data: { children: [] } })
      }),
    )

    const res = await runCli([
      'growth', 'promote', 'radar',
      '--project', 'payoutcheck',
      '--site-url', 'https://payoutcheck.com',
      '--query', 'shopify payout reconciliation',
      '--sources', 'hn',
      '--save-leads',
      '--asset-id', 'dist_radar_7',
      '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as {
      saved_leads_count: number
      skipped_self_promo_count: number
      skipped_pre_2024_count: number
      opportunities: Array<{
        title: string
        lead_id?: string
        placement?: string
        tracked_landing_url: string
        reply_draft: string
      }>
    }

    expect(data.saved_leads_count).toBe(1)
    expect(data.skipped_self_promo_count).toBe(1)
    expect(data.skipped_pre_2024_count).toBe(1)
    expect(savedLeadBodies).toHaveLength(1)
    expect(savedLeadBodies[0]).toMatchObject({
      source_platform: 'hackernews',
      post_type: 'switching_intent',
    })
    const savedOpp = data.opportunities.find((o) => o.lead_id === 'lead_1')
    expect(savedOpp).toBeDefined()
    expect(savedOpp!.tracked_landing_url).toContain('utm_content=dist_radar_7')
    expect(savedOpp!.tracked_landing_url).toContain('ak_pl=reply_lead_1')
    expect(savedOpp!.reply_draft).toContain('ak_pl=reply_lead_1')
  })

  it('growth promote roi prioritizes /content-funnel with honest null platform_clicks and strict <30 low-sample guard', async () => {
    // Low-sample guard in computePromotionRoi (<30 never PRUNE)
    const fallbackRoi = computePromotionRoi({
      appId: 'demo',
      windowDays: 28,
      channels: [
        { channel: 'reddit', visitors: 29, conversions: 0 },
        { channel: 'x', visitors: 55, conversions: 0 },
      ],
      distributions: [],
      totalRevenueUsd: 0,
      totalAiCostUsd: 0,
    })
    expect(fallbackRoi.channels.find((c) => c.channel === 'reddit')?.recommendation).toBe('COLLECT_MORE_DATA')
    expect(fallbackRoi.channels.find((c) => c.channel === 'x')?.recommendation).toBe('PRUNE')

    // Per-content funnel primary path
    const report = buildContentFunnelRoiReport({
      appId: 'demo',
      windowDays: 28,
      rawPayload: {
        window_days: 28,
        items: [
          {
            asset_id: 'dist_low',
            title: 'Early X Reply',
            channel: 'x',
            kind: 'social_post',
            direct_visitors: 10,
            reply_visitors: 15,
            sample_viewed_2a: 12,
            own_input_2b: 0,
            paid_orders: 0,
            net_revenue_usd: 0,
          },
          {
            asset_id: 'dist_win',
            title: 'Reddit Breakdown',
            channel: 'reddit',
            kind: 'community_reply',
            direct_visitors: 20,
            reply_visitors: 40,
            sample_viewed_2a: 35,
            own_input_2b: 18,
            paid_orders: 2,
            net_revenue_usd: 58,
          },
        ],
      },
    })
    const lowRow = report.contents.find((c) => c.asset_id === 'dist_low')!
    const winRow = report.contents.find((c) => c.asset_id === 'dist_win')!
    expect(lowRow.total_visitors).toBe(25)
    expect(lowRow.recommendation).toBe('COLLECT_MORE_DATA') // NEVER PRUNE when < 30!
    expect(lowRow.platform_clicks).toBeNull() // honest null
    expect(winRow.recommendation).toBe('SCALE')
    expect(winRow.net_revenue_usd).toBe(58)

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/content-funnel')) {
          return Response.json({
            window_days: 28,
            items: [
              {
                asset_id: 'dist_low',
                title: 'Early X Reply',
                channel: 'x',
                direct_visitors: 10,
                reply_visitors: 15,
                sample_viewed_2a: 8,
                own_input_2b: 0,
                paid_orders: 0,
                net_revenue_usd: 0,
              },
            ],
          })
        }
        return new Response('unexpected', { status: 500 })
      }),
    )

    const cliRes = await runCli([
      'growth', 'promote', 'roi',
      '--project', 'demo', '--days', '28', '--env', 'production',
      '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(cliRes.exitCode).toBe(EXIT_CODES.OK)
    const cliData = JSON.parse(cliRes.stdout).data
    expect(cliData.source).toBe('content_funnel')
    expect(cliData.contents[0].platform_clicks).toBeNull()
    expect(cliData.contents[0].recommendation).toBe('COLLECT_MORE_DATA')
  })

  it('growth promote media scans leaks deterministically, builds H.264/2-pass GIF FFmpeg recipes, and runs dry-run studio plan', async () => {
    const leaky = scanMediaArtifactLeaks({
      url: 'https://example.com/app#gf_ticket=secret99',
      html: '<div>Authorization: Bearer super_secret_token_12345</div><p>Total: NaN TODO_REPLACE undefined</p>',
      metadata: { title: 'sk-live1234567890abcdef1234' },
    })
    expect(leaky.clean).toBe(false)
    const rules = new Set(leaky.findings.map((f) => f.rule))
    expect(rules.has('gf_ticket_fragment')).toBe(true)
    expect(rules.has('authorization_header')).toBe(true)
    expect(rules.has('openai_or_stripe_secret')).toBe(true)
    expect(rules.has('todo_replace_placeholder')).toBe(true)
    expect(rules.has('rendered_undefined')).toBe(true)
    expect(rules.has('rendered_nan')).toBe(true)

    const clean = scanMediaArtifactLeaks({
      url: 'https://payoutcheck.com/tool',
      html: '<html><body><h1>PayoutCheck</h1><p>Instant zero-login reconciliation.</p></body></html>',
      metadata: { title: 'PayoutCheck' },
    })
    expect(clean.clean).toBe(true)

    const ffmpeg = buildPromoteMediaFfmpegCommands({
      inputPath: '/tmp/in.webm',
      mp4Path: '/tmp/out.mp4',
      gifPath: '/tmp/out.gif',
      palettePath: '/tmp/palette.png',
      recordSeconds: 15,
    })
    expect(ffmpeg.mp4.command).toContain('libx264')
    expect(ffmpeg.mp4.command).toContain('yuv420p')
    expect(ffmpeg.mp4.command).toContain('+faststart')
    expect(ffmpeg.gif.pass1_command).toContain('palettegen')
    expect(ffmpeg.gif.pass2_command).toContain('paletteuse')

    const outDir = join(makeTempDir('aisaas-media-dry-'), 'artifacts')
    const dryRes = await runCli([
      'growth', 'promote', 'media',
      '--url', 'https://payoutcheck.com',
      '--out-dir', outDir,
      '--record-seconds', '12',
      '--title', 'PayoutCheck',
      '--og-subtitle', 'Zero-login weekly payout reconciliation',
      '--dry-run', '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(outDir)).toBe(false) // dry-run writes nothing
    const dryData = JSON.parse(dryRes.stdout).data
    expect(dryData.viewports.map((v: { id: string; width: number; height: number }) => `${v.id}:${v.width}x${v.height}`)).toEqual([
      'desktop:1440x900',
      'tablet:768x1024',
      'mobile:390x844',
    ])
    expect(dryData.og_card).toMatchObject({ width: 1200, height: 630 })
    expect(dryData.leak_scan.clean).toBe(true)

    // Leaky URL blocked by gate
    const blockedRes = await runCli([
      'growth', 'promote', 'media',
      '--url', 'https://payoutcheck.com/#gf_ticket=leak123',
      '--dry-run', '--json',
    ])
    expect(blockedRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(blockedRes.stdout).error.code).toBe('MEDIA_LEAK_DETECTED')
  })
})

describe('3. Outreach D1 sync & RECONCILING_REQUIRED on post-dispatch network timeout', () => {
  it('syncs outreach entries to Console when configured and falls back cleanly when offline', async () => {
    const entry: OutreachLedgerEntry = {
      id: 'out_sync_1',
      project_id: 'demo',
      to: 'editor@example.com',
      domain: 'example.com',
      campaign: 'q1-geo',
      angle: 'geo_citation',
      subject: 'Fact sheet',
      thread_id: 'thr_1',
      message_id: 'msg_1',
      status: 'sent',
      sent_at: '2026-12-28T00:00:00Z',
      followups: 0,
    }

    // Offline fallback when no creds configured
    const emptyHome = makeTempDir('aisaas-outreach-offline-')
    setTempEnv('AISAAS_HOME_DIR', emptyHome)
    setTempEnv('AISAAS_CONSOLE_URL', undefined)
    setTempEnv('AISAAS_CONSOLE_TOKEN', undefined)
    const offlineSync = await syncOutreachEntryToConsole(
      { flags: {}, cwd: emptyHome },
      'production',
      'demo',
      entry,
    )
    expect(offlineSync.synced).toBe(false)
    expect(offlineSync.offline_fallback).toBe(true)

    // Connected Console sync + list
    const calls: string[] = []
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (init?.method === 'POST') {
        return Response.json({ ok: true, entry })
      }
      return Response.json({ entries: [entry] })
    })
    const flags = { url: CONSOLE_URL, token: CONSOLE_TOKEN }
    const synced = await syncOutreachEntryToConsole(
      { flags, cwd: emptyHome },
      'production',
      'demo',
      entry,
      { fetchImpl: mockFetch as unknown as typeof fetch },
    )
    expect(synced.ok).toBe(true)
    expect(synced.synced).toBe(true)

    const listed = await listOutreachEntriesFromConsole(
      { flags, cwd: emptyHome },
      'production',
      'demo',
      { fetchImpl: mockFetch as unknown as typeof fetch },
    )
    expect(listed.ok).toBe(true)
    expect(listed.entries).toHaveLength(1)
    expect(calls[0]).toContain('/v1/projects/demo/environments/production/outreach-entries')
    expect(calls[1]).toContain('/v1/projects/demo/environments/production/outreach-entries')
  })

  it('marks outreach entry reconciling and returns RECONCILING_REQUIRED with remote_applied=null on Gmail send timeout', async () => {
    const workDir = makeTempDir('aisaas-outreach-timeout-')
    const ledgerPath = join(workDir, 'outreach-ledger.json')
    let consoleSyncedReconciling = false

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === `${CONSOLE_URL}/v1/control/credentials/gmail/access-token`) {
          return Response.json({ ok: true, access_token: 'ya29.test_tok' })
        }
        if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/profile') {
          return Response.json({ emailAddress: 'founder@demo.test' })
        }
        if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') {
          const err = new Error('The operation was aborted due to timeout')
          err.name = 'TimeoutError'
          throw err
        }
        if (url.endsWith('/outreach-entries') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { status?: string }
          if (body.status === 'reconciling') consoleSyncedReconciling = true
          return Response.json({ ok: true })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const sendRes = await runCli([
      'growth', 'outreach', 'send',
      '--project', 'demo',
      '--to', 'editor@target.test',
      '--domain', 'target.test',
      '--campaign', 'timeout-test',
      '--env', 'production',
      '--ledger', ledgerPath,
      '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(sendRes.exitCode).toBe(EXIT_CODES.TIMEOUT)
    const env = CliEnvelopeSchema.parse(JSON.parse(sendRes.stdout))
    expect(env.ok).toBe(false)
    expect(env.error?.code).toBe(RECONCILING_REQUIRED)
    expect(env.error?.retryable).toBe(false)
    expect(env.execution?.remote_applied).toBeNull()
    expect(consoleSyncedReconciling).toBe(true)

    // Ledger persisted as reconciling — blocks blind retry!
    const ledger = readOutreachLedger(ledgerPath)
    expect(ledger.entries).toHaveLength(1)
    expect(ledger.entries[0].status).toBe('reconciling')

    const retryRes = await runCli([
      'growth', 'outreach', 'send',
      '--project', 'demo',
      '--to', 'editor@target.test',
      '--domain', 'target.test',
      '--campaign', 'timeout-test',
      '--env', 'production',
      '--ledger', ledgerPath,
      '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(retryRes.exitCode).toBe(EXIT_CODES.CONTRACT_CONFLICT)
    expect(JSON.parse(retryRes.stdout).error.code).toBe('OUTREACH_DUPLICATE')

    // growth outreach status preserves reconciling status
    const statusRes = await runCli([
      'growth', 'outreach', 'status',
      '--project', 'demo', '--ledger', ledgerPath, '--json',
    ])
    expect(statusRes.exitCode).toBe(EXIT_CODES.OK)
    const statusData = JSON.parse(statusRes.stdout).data
    expect(statusData.summary.reconciling).toBe(1)
    expect(statusData.entries[0].status).toBe('reconciling')
  })
})

describe('4. Discover dual-flywheel commands (lead, smoke-test, keyword-lock) & pain/brief enhancements', () => {
  it('classifies delivery_fit, builds Upwork action dorks, and builds US 4-keyword KD summary', () => {
    const dorks = buildUpworkAndActionDorkQueries('shopify payout reconciliation')
    expect(dorks.action_keywords).toEqual(ACTION_PAIN_KEYWORDS)
    expect(dorks.upwork_dorks.some((d) => d.query.includes('manual reconciliation'))).toBe(true)
    expect(dorks.upwork_dorks.some((d) => d.query.includes('every Monday'))).toBe(true)
    expect(dorks.upwork_dorks.some((d) => d.query.includes('change fields myself'))).toBe(true)
    expect(dorks.upwork_dorks.some((d) => d.query.includes('handover'))).toBe(true)

    expect(classifyDeliveryFit({ seed: 'csv payout reconciliation checker' }).delivery_fit).toBe('zero_oauth')
    expect(classifyDeliveryFit({ seed: 'dmarc dns record checker' }).delivery_fit).toBe('light_api')
    expect(classifyDeliveryFit({ seed: 'quickbooks sync crm integration' }).delivery_fit).toBe('heavy_oauth')
    expect(classifyDeliveryFit({ seed: 'linkedin scraper with proxy rotation' }).delivery_fit).toBe('heavy_scrape')

    const kd = buildUs4KeywordKdSummary({
      seed: 'csv payout checker',
      keywordMetrics: { search_volume: 1600, keyword_difficulty: 18, cpc_usd: 3.2 },
      suggestions: [
        { keyword: 'csv payout checker free' },
        { keyword: 'shopify payout csv reconciler' },
        { keyword: 'stripe payout reconciliation template' },
      ],
    })
    expect(kd.market).toBe('US')
    expect(kd.location_code).toBe(2840)
    expect(kd.keywords).toHaveLength(4)
    expect(kd.avg_kd).toBe(18)
    expect(kd.kd_gate_passed).toBe(true)
  })

  it('wires discover lead, smoke-test, and keyword-lock commands to exact Control Plane endpoints', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const method = (init?.method ?? 'GET').toUpperCase()
        const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : null
        calls.push({ method, path: `${url.pathname}${url.search}`, body })

        if (url.pathname === '/v1/control/leads' && method === 'GET') {
          return Response.json({ total: 1, leads: [{ lead_id: 'lead_1' }] })
        }
        if (url.pathname === '/v1/control/leads' && method === 'POST') {
          return Response.json({ lead_id: 'lead_2', status: 'new' })
        }
        if (url.pathname === '/v1/control/leads/lead_2' && method === 'PATCH') {
          return Response.json({ lead_id: 'lead_2', status: body.status })
        }
        if (url.pathname === '/v1/control/smoke-tests' && method === 'GET') {
          return Response.json({ total: 1, smoke_tests: [{ smoke_id: 'smk_1', status: 'active' }] })
        }
        if (url.pathname === '/v1/control/smoke-tests' && method === 'POST') {
          return Response.json({ smoke_id: 'smk_1', status: 'active' })
        }
        if (url.pathname === '/v1/control/smoke-tests/smk_1/outreach' && method === 'POST') {
          return Response.json({ smoke_id: 'smk_1', recorded: true })
        }
        if (url.pathname === '/v1/control/smoke-tests/smk_1' && method === 'PATCH') {
          return Response.json({
            smoke_id: 'smk_1',
            status: body.status,
            verdict: body.verdict,
            notes: body.notes,
          })
        }
        if (url.pathname === '/v1/control/smoke-tests/smk_1/evaluate' && method === 'POST') {
          return Response.json({
            ok: true,
            decision: 'passed',
            window_elapsed: false,
            smoke_test: { smoke_id: 'smk_1', status: 'passed', qualified_submissions: 4, pass_threshold: 3 },
          })
        }
        if (url.pathname === '/v1/control/keyword-locks' && method === 'GET') {
          return Response.json({ total: 1, locks: [{ lock_id: 'kwl_1' }] })
        }
        if (url.pathname === '/v1/control/keyword-locks/check' && method === 'POST') {
          return Response.json({ available: true, conflicts: [] })
        }
        if (url.pathname === '/v1/control/keyword-locks' && method === 'POST') {
          return Response.json({ lock_id: 'kwl_1', keyword: body.keyword, project_id: body.project_id })
        }
        if (url.pathname === '/v1/control/keyword-locks/kwl_1' && method === 'DELETE') {
          return Response.json({ released: true, lock_id: 'kwl_1' })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const authFlags = ['--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json']

    expect((await runCli(['discover', 'lead', 'list', '--status', 'new', ...authFlags])).exitCode).toBe(EXIT_CODES.OK)
    expect(
      (
        await runCli([
          'discover', 'lead', 'add',
          '--source-platform', 'upwork',
          '--post-type', 'pain_report',
          '--title', 'Manual reconciliation every Monday',
          '--lead-url', 'https://upwork.com/jobs/123',
          ...authFlags,
        ])
      ).exitCode,
    ).toBe(EXIT_CODES.OK)
    expect(
      (await runCli(['discover', 'lead', 'update', 'lead_2', '--status', 'replied', ...authFlags])).exitCode,
    ).toBe(EXIT_CODES.OK)

    expect((await runCli(['discover', 'smoke-test', 'list', ...authFlags])).exitCode).toBe(EXIT_CODES.OK)
    expect(
      (
        await runCli([
          'discover', 'smoke-test', 'create',
          '--title', 'Payout Reconciler Smoke',
          '--keyword', 'shopify payout reconciliation',
          '--target-contacts', '20',
          ...authFlags,
        ])
      ).exitCode,
    ).toBe(EXIT_CODES.OK)
    expect(
      (
        await runCli([
          'discover', 'smoke-test', 'touch', 'smk_1',
          '--channel', 'reddit', '--contact', 'u/founder', '--replied',
          ...authFlags,
        ])
      ).exitCode,
    ).toBe(EXIT_CODES.OK)
    expect((await runCli(['discover', 'smoke-test', 'status', 'smk_1', ...authFlags])).exitCode).toBe(EXIT_CODES.OK)
    expect(
      (
        await runCli([
          'discover', 'smoke-test', 'status', 'smk_1',
          '--status', 'passed', '--verdict', 'go', '--notes', '4/20 replied, 2 paid',
          ...authFlags,
        ])
      ).exitCode,
    ).toBe(EXIT_CODES.OK)

    const evalDryRes = await runCli([
      'discover', 'smoke-test', 'evaluate', 'smk_1', '--dry-run', ...authFlags,
    ])
    expect(evalDryRes.exitCode).toBe(EXIT_CODES.OK)
    const evalDryEnv = CliEnvelopeSchema.parse(JSON.parse(evalDryRes.stdout))
    expect(evalDryEnv.command_id).toBe('discover.smoke_test.evaluate')
    expect(evalDryEnv.execution).toEqual({ mode: 'preview', remote_applied: false })

    const evalRes = await runCli([
      'discover', 'smoke-test', 'evaluate', 'smk_1', ...authFlags,
    ])
    expect(evalRes.exitCode).toBe(EXIT_CODES.OK)
    const evalEnv = CliEnvelopeSchema.parse(JSON.parse(evalRes.stdout))
    expect(evalEnv.command_id).toBe('discover.smoke_test.evaluate')
    expect((evalEnv.data as Record<string, unknown>).decision).toBe('passed')

    expect((await runCli(['discover', 'keyword-lock', 'list', ...authFlags])).exitCode).toBe(EXIT_CODES.OK)
    expect(
      (
        await runCli([
          'discover', 'keyword-lock', 'check', 'shopify payout reconciliation',
          '--project', 'payoutcheck', ...authFlags,
        ])
      ).exitCode,
    ).toBe(EXIT_CODES.OK)
    expect(
      (
        await runCli([
          'discover', 'keyword-lock', 'acquire', 'shopify payout reconciliation',
          '--project', 'payoutcheck', '--ttl-days', '90', ...authFlags,
        ])
      ).exitCode,
    ).toBe(EXIT_CODES.OK)
    expect(
      (await runCli(['discover', 'keyword-lock', 'release', 'kwl_1', ...authFlags])).exitCode,
    ).toBe(EXIT_CODES.OK)

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/control/leads?status=new',
      'POST /v1/control/leads',
      'PATCH /v1/control/leads/lead_2',
      'GET /v1/control/smoke-tests',
      'POST /v1/control/smoke-tests',
      'POST /v1/control/smoke-tests/smk_1/outreach',
      'GET /v1/control/smoke-tests',
      'PATCH /v1/control/smoke-tests/smk_1',
      'POST /v1/control/smoke-tests/smk_1/evaluate',
      'GET /v1/control/keyword-locks',
      'POST /v1/control/keyword-locks/check',
      'POST /v1/control/keyword-locks',
      'DELETE /v1/control/keyword-locks/kwl_1',
    ])

    // Verify invalid smoke-test status enum values are strictly rejected and missing smoke-id fails on evaluate
    for (const badStatus of ['completed', 'killed', 'unknown']) {
      const badRes = await runCli([
        'discover', 'smoke-test', 'status', 'smk_1',
        '--status', badStatus, ...authFlags,
      ])
      expect(badRes.exitCode, `expected invalid status "${badStatus}" to fail`).toBe(EXIT_CODES.INVALID_ARGS)
      expect(JSON.parse(badRes.stdout).error.code).toBe('INVALID_FLAG_VALUE')
    }
    const missingEvalIdRes = await runCli(['discover', 'smoke-test', 'evaluate', ...authFlags])
    expect(missingEvalIdRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingEvalIdRes.stdout).error.code).toBe('MISSING_SMOKE_ID')
  })

  it('attaches upwork_dorks and delivery_fit on discover pain --upwork-dorks and delivery_fit + us_4_keyword_kd_summary on discover brief', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('suggestqueries.google.com')) {
          return Response.json(['shopify csv reconciliation', ['shopify csv reconciliation tool', 'shopify csv reconciliation template']])
        }
        return Response.json({ hits: [], items: [], data: { children: [] } })
      }),
    )
    const painRes = await runCli([
      'discover', 'pain',
      '--query', 'shopify csv reconciliation',
      '--upwork-dorks', '--json',
    ])
    expect(painRes.exitCode).toBe(EXIT_CODES.OK)
    const painData = JSON.parse(painRes.stdout).data
    expect(Array.isArray(painData.upwork_dorks)).toBe(true)
    expect(painData.action_keyword_templates).toHaveLength(4)
    expect(painData.delivery_fit.delivery_fit).toBe('zero_oauth')

    const briefRes = await runCli([
      'discover', 'brief',
      '--seed', 'csv payout reconciliation',
      '--upwork-dorks', '--offline', '--dry-run', '--json',
    ])
    expect(briefRes.exitCode).toBe(EXIT_CODES.OK)
    const briefData = JSON.parse(briefRes.stdout).data
    expect(briefData.delivery_fit.delivery_fit).toBe('zero_oauth')
    expect(briefData.us_4_keyword_kd_summary).toMatchObject({
      market: 'US',
      location_code: 2840,
      language_code: 'en',
      target_keyword_count: 4,
    })
    expect(briefData.us_4_keyword_kd_summary.keywords).toHaveLength(4)
    expect(Array.isArray(briefData.upwork_dorks)).toBe(true)
    expect(briefData.action_keyword_templates).toHaveLength(4)
  })
})

describe('5. Ops dual-flywheel commands (delay-queue, skill-metrics, brief)', () => {
  it('wires ops delay-queue list|veto|flush, ops skill-metrics log|report, and ops brief to Control Plane endpoints', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const method = (init?.method ?? 'GET').toUpperCase()
        const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : null
        calls.push({ method, path: `${url.pathname}${url.search}`, body })

        if (url.pathname === '/v1/control/delayed-actions' && method === 'GET') {
          return Response.json({ total: 1, actions: [{ action_id: 'act_1', status: 'pending' }] })
        }
        if (url.pathname === '/v1/control/delayed-actions/act_1/veto' && method === 'POST') {
          return Response.json({ action_id: 'act_1', status: 'vetoed', vetoed: true })
        }
        if (url.pathname === '/v1/control/delayed-actions/flush' && method === 'POST') {
          return Response.json({ flushed_count: 1, actions: [{ action_id: 'act_2', status: 'executed' }] })
        }
        if (url.pathname === '/v1/control/skill-invocations' && method === 'POST') {
          return Response.json({ invocation_id: 'inv_1', skill_name: body.skill_name, status: body.status })
        }
        if (url.pathname === '/v1/control/skill-invocations/metrics' && method === 'GET') {
          return Response.json({ window_days: 28, metrics: [{ skill_name: 'aisaaskit-loop-growth', runs: 12 }] })
        }
        if (url.pathname === '/v1/control/skill-invocations' && method === 'GET') {
          return Response.json({ invocations: [{ invocation_id: 'inv_1' }] })
        }
        if (url.pathname === '/v1/control/morning-brief' && method === 'GET') {
          return Response.json({
            generated_at: '2026-12-30T08:00:00Z',
            summary: { pending_delayed_actions: 1, reconciling_count: 0 },
            delayed_actions: [],
            reconciling_items: [],
          })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const authFlags = ['--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json']

    expect(
      (await runCli(['ops', 'delay-queue', 'list', '--status', 'pending', ...authFlags])).exitCode,
    ).toBe(EXIT_CODES.OK)
    expect(
      (await runCli(['ops', 'delay-queue', 'veto', 'act_1', '--reason', 'Hold release', ...authFlags])).exitCode,
    ).toBe(EXIT_CODES.OK)
    expect(
      (await runCli(['ops', 'delay-queue', 'flush', '--project', 'demo', '--limit', '5', ...authFlags])).exitCode,
    ).toBe(EXIT_CODES.OK)
    expect(
      (
        await runCli([
          'ops', 'skill-metrics', 'log',
          '--skill', 'aisaaskit-loop-growth',
          '--project', 'demo',
          '--status', 'ok',
          '--duration-ms', '3200',
          '--cost-usd', '0.02',
          ...authFlags,
        ])
      ).exitCode,
    ).toBe(EXIT_CODES.OK)
    const reportRes = await runCli([
      'ops', 'skill-metrics', 'report',
      '--days', '28', '--skill', 'aisaaskit-loop-growth', '--include-invocations',
      ...authFlags,
    ])
    expect(reportRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(reportRes.stdout).data.invocations).toHaveLength(1)

    const briefRes = await runCli(['ops', 'brief', '--days', '7', ...authFlags])
    expect(briefRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(briefRes.stdout).data.summary.pending_delayed_actions).toBe(1)

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/control/delayed-actions?status=pending',
      'POST /v1/control/delayed-actions/act_1/veto',
      'POST /v1/control/delayed-actions/flush',
      'POST /v1/control/skill-invocations',
      'GET /v1/control/skill-invocations/metrics?days=28&skill_name=aisaaskit-loop-growth',
      'GET /v1/control/skill-invocations?days=28&skill_name=aisaaskit-loop-growth',
      'GET /v1/control/morning-brief?env=production&days=7',
    ])
  })
})
