import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import {
  MACOS_GOOGLE_CHROME_PATH,
  PUBLISH_PLATFORMS,
  QA_ISOLATION_HEADERS,
  buildQaIsolatedCaptureUrl,
  derivePublishDedupKey,
  executePromoteMedia,
  resolvePromoteMediaChromePath,
  resolvePublishPlatformPolicy,
  runCli,
  type PromoteMediaPlaywrightChromiumLike,
} from '../index.js'

const CONSOLE_URL = 'https://console.phase2.test'
const CONSOLE_TOKEN = 'tok_phase2_publish_test_123'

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

describe('1. growth publish <subcommand> (Phase 2 multi-platform publishing orchestration)', () => {
  it('enforces A4_human_approval for draft platforms and L1_delayed for official API platforms', () => {
    expect(PUBLISH_PLATFORMS).toEqual([
      'devto',
      'hashnode',
      'github_rules_repo',
      'x_official',
      'youtube',
      'reddit_draft',
      'hn_draft',
      'directory_draft',
      'youtube_draft',
    ])

    for (const p of ['devto', 'hashnode', 'github_rules_repo', 'x_official', 'youtube'] as const) {
      const policy = resolvePublishPlatformPolicy(p)
      expect(policy.autonomy_level).toBe('L1_delayed')
      expect(policy.requires_human_approval).toBe(false)
      expect(policy.is_official_api).toBe(true)
    }

    for (const p of ['reddit_draft', 'hn_draft', 'directory_draft', 'youtube_draft'] as const) {
      const policy = resolvePublishPlatformPolicy(p)
      expect(policy.autonomy_level).toBe('A4_human_approval')
      expect(policy.requires_human_approval).toBe(true)
      expect(policy.is_official_api).toBe(false)
    }

    expect(derivePublishDedupKey('MyApp', 'devto', 'Zero Login CSV Guide')).toBe(
      'myapp:devto:zero-login-csv-guide',
    )
    expect(derivePublishDedupKey('MyApp', 'devto', 'Ignored Title', 'launch-v1')).toBe(
      'myapp:devto:launch-v1',
    )
  })

  it('wires adapters, schedule (--body-file & --body), list, approve, cancel, and run-due to Console Phase 2 endpoints', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const method = (init?.method ?? 'GET').toUpperCase()
        const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : null
        calls.push({ method, path: `${url.pathname}${url.search}`, body })

        if (url.pathname === '/v1/control/publish-adapters/status' && method === 'GET') {
          return Response.json({
            adapters: [
              { platform: 'devto', configured: true },
              { platform: 'hashnode', configured: false, missing_keys: ['hashnode_token'] },
              { platform: 'github_rules_repo', configured: true },
              { platform: 'x_official', configured: false, missing_keys: ['x_oauth2_token'] },
            ],
          })
        }
        if (url.pathname === '/v1/control/publish-schedules' && method === 'POST') {
          return Response.json({
            schedule_id: `sched_${body.platform}_1`,
            platform: body.platform,
            autonomy_level: body.autonomy_level,
            status: body.autonomy_level === 'A4_human_approval' ? 'pending_approval' : 'scheduled',
          })
        }
        if (url.pathname === '/v1/control/publish-schedules' && method === 'GET') {
          return Response.json({
            total: 2,
            schedules: [{ schedule_id: 'sched_devto_1', platform: 'devto', status: 'scheduled' }],
          })
        }
        if (url.pathname === '/v1/control/publish-schedules/sched_reddit_1/approve' && method === 'POST') {
          return Response.json({
            schedule_id: 'sched_reddit_1',
            status: 'approved',
            published_url: body.published_url ?? null,
            external_post_id: body.external_post_id ?? null,
          })
        }
        if (url.pathname === '/v1/control/publish-schedules/sched_devto_1/cancel' && method === 'POST') {
          return Response.json({ schedule_id: 'sched_devto_1', status: 'cancelled' })
        }
        if (url.pathname === '/v1/control/publish-schedules/run-due' && method === 'POST') {
          return Response.json({ processed: 1, results: [{ schedule_id: 'sched_devto_1', ok: true }] })
        }
        if (url.pathname === '/v1/control/publish-schedules/auto-draft' && method === 'POST') {
          return Response.json({
            ok: true,
            dry_run: Boolean(body.dry_run),
            projects_scanned: 2,
            reports_discovered: 6,
            drafts_created: 2,
            created: [{ schedule_id: 'psch_auto_1', platform: 'devto', status: 'awaiting_a4' }],
          })
        }
        if (url.pathname === '/v1/control/social-metrics/sync' && method === 'POST') {
          return Response.json({
            ok: true,
            assets_scanned: 2,
            assets_updated: 2,
            leads_created: 1,
            errors: [],
            results: [{ asset_id: 'dist-1', platform: 'devto', metrics: { views: 120 } }],
          })
        }
        if (url.pathname === '/v1/control/publish-schedules/sched_devto_1' && method === 'GET') {
          return Response.json({
            ok: true,
            schedule: {
              schedule_id: 'sched_devto_1',
              platform: 'devto',
              title: 'Zero-Login CSV Validation Cuts Spend 60%',
              body_markdown: 'Our browser-local CSV pre-cleaner cuts SMTP verification spend by 60% across 50,000 rows.',
              tracked_url: 'https://payoutcheck.com/blog/csv?utm_source=devto&utm_content=dist-1&ak_pl=sched_devto',
              media_urls: [],
            },
          })
        }
        if (url.hostname === 'payoutcheck.com' && url.pathname === '/blog/csv') {
          return new Response('ok', { status: 200 })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    // 1. adapters
    const adaptersRes = await runCli([
      'growth', 'publish', 'adapters',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(adaptersRes.exitCode).toBe(EXIT_CODES.OK)
    const adaptersEnv = CliEnvelopeSchema.parse(JSON.parse(adaptersRes.stdout))
    expect(adaptersEnv.ok).toBe(true)
    expect(calls[0]).toEqual({
      method: 'GET',
      path: '/v1/control/publish-adapters/status',
      body: null,
    })

    // 2. schedule official API platform (devto) with --body-file
    const dir = makeTempDir('aisaas-publish-body-')
    const bodyPath = join(dir, 'article.md')
    writeFileSync(bodyPath, '# Zero-Login CSV Audit\n\nReconcile weekly exports cleanly.', 'utf8')

    const devtoRes = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'payoutcheck',
      '--platform', 'devto',
      '--title', 'Zero-Login CSV Audit',
      '--body-file', bodyPath,
      '--canonical-url', 'https://payoutcheck.com/blog/csv-audit',
      '--tracked-url', 'https://payoutcheck.com/?utm_source=devto&utm_content=dist_1&ak_pl=article_cta',
      '--tags', 'webdev, csv, saas, webdev',
      '--media-urls', 'https://payoutcheck.com/media/before.png,https://payoutcheck.com/media/after.png',
      '--scheduled-for', '2026-12-31T18:00:00Z',
      '--angle-key', 'csv-reconcile-v1',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(devtoRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[1]).toMatchObject({
      method: 'POST',
      path: '/v1/control/publish-schedules',
      body: {
        project_id: 'payoutcheck',
        platform: 'devto',
        title: 'Zero-Login CSV Audit',
        body_markdown: '# Zero-Login CSV Audit\n\nReconcile weekly exports cleanly.',
        canonical_url: 'https://payoutcheck.com/blog/csv-audit',
        tracked_url: 'https://payoutcheck.com/?utm_source=devto&utm_content=dist_1&ak_pl=article_cta',
        tags: ['webdev', 'csv', 'saas'],
        media_urls: [
          'https://payoutcheck.com/media/before.png',
          'https://payoutcheck.com/media/after.png',
        ],
        scheduled_for: '2026-12-31T18:00:00.000Z',
        angle_key: 'csv-reconcile-v1',
        autonomy_mode: 'L1_delayed',
        autonomy_level: 'L1_delayed',
        dedup_key: 'payoutcheck:devto:csv-reconcile-v1',
      },
    })

    // 3. schedule draft platform (reddit_draft) enforces A4_human_approval
    const redditRes = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'payoutcheck',
      '--platform', 'reddit_draft',
      '--title', 'Built a zero-login payout reconciler',
      '--body', 'Feedback welcome on edge cases.',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(redditRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[2]).toMatchObject({
      method: 'POST',
      path: '/v1/control/publish-schedules',
      body: {
        project_id: 'payoutcheck',
        platform: 'reddit_draft',
        autonomy_mode: 'A4_human_approval',
        autonomy_level: 'A4_human_approval',
      },
    })

    // 4. list with filters
    const listRes = await runCli([
      'growth', 'publish', 'list',
      '--project', 'payoutcheck', '--platform', 'devto', '--status', 'scheduled', '--limit', '20',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(listRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[3]).toEqual({
      method: 'GET',
      path: '/v1/control/publish-schedules?project_id=payoutcheck&platform=devto&status=scheduled&limit=20',
      body: null,
    })

    // 5. approve
    const approveRes = await runCli([
      'growth', 'publish', 'approve', 'sched_reddit_1',
      '--published-url', 'https://reddit.com/r/saas/comments/xyz123',
      '--external-post-id', 't3_xyz123',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(approveRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[4]).toEqual({
      method: 'POST',
      path: '/v1/control/publish-schedules/sched_reddit_1/approve',
      body: {
        published_url: 'https://reddit.com/r/saas/comments/xyz123',
        external_post_id: 't3_xyz123',
      },
    })

    // 6. cancel
    const cancelRes = await runCli([
      'growth', 'publish', 'cancel', 'sched_devto_1',
      '--reason', 'Superseded by v2',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(cancelRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[5]).toEqual({
      method: 'POST',
      path: '/v1/control/publish-schedules/sched_devto_1/cancel',
      body: { reason: 'Superseded by v2' },
    })

    // 7. run-due
    const runDueRes = await runCli([
      'growth', 'publish', 'run-due',
      '--limit', '5', '--env', 'production',
      '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(runDueRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[6]).toEqual({
      method: 'POST',
      path: '/v1/control/publish-schedules/run-due',
      body: { limit: 5 },
    })
    const runDueEnv = CliEnvelopeSchema.parse(JSON.parse(runDueRes.stdout))
    expect(runDueEnv.execution).toEqual({ mode: 'apply', remote_applied: true })

    // 8. auto-draft (Phase 3B report-to-platform syndication auto-drafter)
    const autoDraftRes = await runCli([
      'growth', 'publish', 'auto-draft',
      '--project', 'dtcshield', '--platforms', 'devto,reddit_draft',
      '--max-per-project', '2', '--max-total', '4', '--dry-run',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(autoDraftRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[7]).toEqual({
      method: 'POST',
      path: '/v1/control/publish-schedules/auto-draft',
      body: {
        dry_run: true,
        project_id: 'dtcshield',
        platforms: ['devto', 'reddit_draft'],
        max_per_project: 2,
        max_total: 4,
      },
    })
    const autoDraftEnv = CliEnvelopeSchema.parse(JSON.parse(autoDraftRes.stdout))
    expect(autoDraftEnv.execution).toEqual({ mode: 'preview', remote_applied: false })

    // 9. sync-metrics (Phase 3B external social/blog metrics pull-back)
    const syncMetricsRes = await runCli([
      'growth', 'publish', 'sync-metrics',
      '--project', 'aisaaskit',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(syncMetricsRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[8]).toEqual({
      method: 'POST',
      path: '/v1/control/social-metrics/sync',
      body: { env: 'production', project_id: 'aisaaskit' },
    })
    const syncMetricsEnv = CliEnvelopeSchema.parse(JSON.parse(syncMetricsRes.stdout))
    expect(syncMetricsEnv.execution).toEqual({ mode: 'apply', remote_applied: true })

    // 10. qa-check online by schedule_id + offline 3-state pass / needs_media / fail
    const qaOnlineRes = await runCli([
      'growth', 'publish', 'qa-check', 'sched_devto_1',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(qaOnlineRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(qaOnlineRes.stdout).data.verdict).toBe('pass')

    const qaFailRes = await runCli([
      'growth', 'publish', 'qa-check',
      '--platform', 'devto',
      '--title', 'Save $19 and 60% today',
      '--body', 'This post talks about a $29 plan saving 45% in benchmarks without mentioning the title numbers.',
      '--json',
    ])
    expect(qaFailRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(qaFailRes.stdout).error.code).toBe('TITLE_BODY_NUMBER_MISMATCH')

    const qaNeedsMediaRes = await runCli([
      'growth', 'publish', 'qa-check',
      '--platform', 'x_official',
      '--title', 'Zero-login parser',
      '--body', 'We built a browser-local CSV validator that runs zero server roundtrips on 50k rows.\n---\nBenchmark: https://example.com/bench?utm_content=dist-1',
      '--require-media', '--stage', 'pre_publish', '--json',
    ])
    expect(qaNeedsMediaRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(qaNeedsMediaRes.stdout).error.code).toBe('CONTENT_QA_NEEDS_MEDIA')

    // Signed negative mismatch must fail (P1-1 parity with Console)
    const qaSignedRes = await runCli([
      'growth', 'publish', 'qa-check',
      '--platform', 'devto',
      '--title', 'Reconciled -$19.15 payout delta',
      '--body', 'Our test showed a +$19.15 credit rather than a shortfall.',
      '--json',
    ])
    expect(qaSignedRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(qaSignedRes.stdout).error.code).toBe('TITLE_BODY_NUMBER_MISMATCH')

    // Code block containing `undefined` / `NaN` must NOT trip Gate 3, and --file resolves via ctx.cwd
    const qaFile = join(dir, 'code-safe.md')
    writeFileSync(
      qaFile,
      '---\ntitle: Save $19 on 1,200 rows\n---\n\nWe saved $19 across 1,200 rows.\n\n```ts\nconst x = undefined\nconst y = Number.isNaN(NaN)\n```\n',
      'utf8',
    )
    const qaFileRes = await runCli(
      ['growth', 'publish', 'qa-check', '--platform', 'devto', '--file', 'code-safe.md', '--json'],
      { cwd: dir },
    )
    expect(qaFileRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(qaFileRes.stdout).data.verdict).toBe('pass')

    // Schedule --force forwards force: true to Console
    const forceDryRes = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'demo', '--platform', 'devto', '--title', 'Force preview',
      '--body', 'Content with --force', '--force', '--dry-run', '--json',
    ])
    expect(forceDryRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(forceDryRes.stdout).data.payload.force).toBe(true)
  })

  it('validates growth publish schedule inputs and supports offline --dry-run preview', async () => {
    const dryRes = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'demo', '--platform', 'hn_draft', '--title', 'Show HN: Zero-login validator',
      '--body', 'Architecture writeup', '--dry-run', '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryEnv = CliEnvelopeSchema.parse(JSON.parse(dryRes.stdout))
    expect(dryEnv.execution).toEqual({ mode: 'preview', remote_applied: false })
    expect((dryEnv.data as Record<string, unknown>).autonomy_level).toBe('A4_human_approval')

    // Invalid platform caught by registry inputSchema enum validation
    const badPlatform = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'demo', '--platform', 'tiktok_auto', '--title', 'Test', '--dry-run', '--json',
    ])
    expect(badPlatform.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badPlatform.stdout).error.code).toBe('INVALID_FLAG_VALUE')

    // Approve & cancel offline --dry-run previews
    const approveDry = await runCli([
      'growth', 'publish', 'approve', 'sched_99',
      '--published-url', 'https://news.ycombinator.com/item?id=123', '--dry-run', '--json',
    ])
    expect(approveDry.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(approveDry.stdout).execution).toEqual({ mode: 'preview', remote_applied: false })

    const cancelDry = await runCli([
      'growth', 'publish', 'cancel', 'sched_99', '--reason', 'draft updated', '--dry-run', '--json',
    ])
    expect(cancelDry.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(cancelDry.stdout).execution).toEqual({ mode: 'preview', remote_applied: false })

    // Conflicting --body and --body-file
    const conflictBody = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'demo', '--platform', 'devto', '--title', 'Test',
      '--body', 'inline', '--body-file', './post.md', '--dry-run', '--json',
    ])
    expect(conflictBody.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(conflictBody.stdout).error.code).toBe('CONFLICTING_BODY_FLAGS')

    // Missing --body-file
    const missingFile = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'demo', '--platform', 'devto', '--title', 'Test',
      '--body-file', '/nonexistent/path/post.md', '--dry-run', '--json',
    ])
    expect(missingFile.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(missingFile.stdout).error.code).toBe('BODY_FILE_NOT_FOUND')

    // Invalid --scheduled-for
    const badIso = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'demo', '--platform', 'devto', '--title', 'Test',
      '--scheduled-for', 'not-a-date', '--dry-run', '--json',
    ])
    expect(badIso.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badIso.stdout).error.code).toBe('INVALID_TIMESTAMP')
  })
})

describe('2. Phase 1 & Phase 3 Console automation commands (weekly review, lead prune/harvest, smoke-test lifecycle-tick)', () => {
  it('calls exact Console endpoints with correct payload flags and execution envelope', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const method = (init?.method ?? 'GET').toUpperCase()
        const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : null
        calls.push({ method, path: `${url.pathname}${url.search}`, body })
        return Response.json({ ok: true, endpoint: url.pathname, received: body })
      }),
    )

    // 1. growth review weekly --dry-run --notify-feishu --auto-create-work-orders
    const weeklyDryRes = await runCli([
      'growth', 'review', 'weekly',
      '--dry-run', '--notify-feishu', '--auto-create-work-orders',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(weeklyDryRes.exitCode).toBe(EXIT_CODES.OK)
    const weeklyDryEnv = CliEnvelopeSchema.parse(JSON.parse(weeklyDryRes.stdout))
    expect(weeklyDryEnv.execution).toEqual({ mode: 'preview', remote_applied: false })
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/v1/control/growth/weekly-review',
      body: {
        dry_run: true,
        notify_feishu: true,
        auto_create_work_orders: true,
      },
    })

    // 2. discover lead prune-noise --dry-run --min-score 42
    const pruneRes = await runCli([
      'discover', 'lead', 'prune-noise',
      '--dry-run', '--min-score', '42',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(pruneRes.exitCode).toBe(EXIT_CODES.OK)
    const pruneEnv = CliEnvelopeSchema.parse(JSON.parse(pruneRes.stdout))
    expect(pruneEnv.execution).toEqual({ mode: 'preview', remote_applied: false })
    expect(calls[1]).toEqual({
      method: 'POST',
      path: '/v1/control/leads/prune-noise',
      body: { dry_run: true, min_score: 42 },
    })

    // 3. discover lead harvest --project payoutcheck --limit-per-project 15
    const harvestRes = await runCli([
      'discover', 'lead', 'harvest',
      '--project', 'payoutcheck', '--limit-per-project', '15',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(harvestRes.exitCode).toBe(EXIT_CODES.OK)
    expect(calls[2]).toEqual({
      method: 'POST',
      path: '/v1/control/leads/harvest',
      body: { project_id: 'payoutcheck', limit_per_project: 15 },
    })

    // 4. discover smoke-test lifecycle-tick --max-auto-create 2 --notify-feishu
    const tickRes = await runCli([
      'discover', 'smoke-test', 'lifecycle-tick',
      '--max-auto-create', '2', '--notify-feishu',
      '--env', 'production', '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(tickRes.exitCode).toBe(EXIT_CODES.OK)
    const tickEnv = CliEnvelopeSchema.parse(JSON.parse(tickRes.stdout))
    expect(tickEnv.execution).toEqual({ mode: 'apply', remote_applied: true })
    expect(calls[3]).toEqual({
      method: 'POST',
      path: '/v1/control/smoke-tests/lifecycle-tick',
      body: {
        dry_run: false,
        max_auto_create: 2,
        notify_feishu: true,
      },
    })
  })
})

describe('3. growth promote kit --schedule', () => {
  it('auto-registers distribution_assets first and schedules qualifying channels with exact utm_content=<asset_id>&ak_pl=...', async () => {
    const dir = makeTempDir('aisaas-kit-schedule-')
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

    let distSeq = 0
    let schedSeq = 0
    const scheduledPayloads: Array<Record<string, unknown>> = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : {}
        if (url.pathname.endsWith('/distributions') && init?.method === 'POST') {
          distSeq += 1
          return Response.json({ asset_id: `dist_${body.channel}_${distSeq}`, status: 'draft' })
        }
        if (url.pathname === '/v1/control/publish-schedules' && init?.method === 'POST') {
          schedSeq += 1
          scheduledPayloads.push(body)
          return Response.json({
            schedule_id: `sched_${schedSeq}`,
            platform: body.platform,
            autonomy_level: body.autonomy_level,
            status: body.autonomy_level === 'A4_human_approval' ? 'pending_approval' : 'scheduled',
          })
        }
        if (url.hostname === 'payoutcheck.com' && url.pathname === '/blog/csv') {
          return new Response('ok', { status: 200 })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const res = await runCli([
      'growth', 'promote', 'kit',
      '--dir', dir,
      '--campaign', 'spring-launch',
      '--channels', 'github_rules_repo,x,reddit',
      '--schedule',
      '--scheduled-for', '2026-12-31T20:00:00Z',
      '--env', 'production',
      '--url', CONSOLE_URL, '--token', CONSOLE_TOKEN, '--json',
    ])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as {
      registered: boolean
      scheduled: boolean
      registered_assets: Array<{ channel: string; asset_id: string }>
      scheduled_posts: Array<{
        channel: string
        platform: string
        autonomy_level: string
        asset_id: string
        tracked_url: string
        schedule_id: string
        status: string
      }>
    }

    expect(data.registered).toBe(true)
    expect(data.scheduled).toBe(true)
    expect(data.registered_assets).toHaveLength(3)
    expect(data.scheduled_posts).toHaveLength(3)
    expect(scheduledPayloads).toHaveLength(3)

    const rulesSched = scheduledPayloads.find((p) => p.platform === 'github_rules_repo')!
    const xSched = scheduledPayloads.find((p) => p.platform === 'x_official')!
    const redditSched = scheduledPayloads.find((p) => p.platform === 'reddit_draft')!

    expect(rulesSched.autonomy_level).toBe('L1_delayed')
    expect(rulesSched.scheduled_for).toBe('2026-12-31T20:00:00.000Z')
    expect(String(rulesSched.tracked_url)).toContain(`utm_content=${String(rulesSched.asset_id)}`)
    expect(String(rulesSched.tracked_url)).toContain('ak_pl=readme_rules_cta')

    expect(xSched.autonomy_level).toBe('L1_delayed')
    expect(String(xSched.tracked_url)).toContain(`utm_content=${String(xSched.asset_id)}`)
    expect(String(xSched.tracked_url)).toContain('ak_pl=reply_x_1')

    expect(redditSched.autonomy_level).toBe('A4_human_approval')
    expect(String(redditSched.tracked_url)).toContain(`utm_content=${String(redditSched.asset_id)}`)
    expect(String(redditSched.tracked_url)).toContain('ak_pl=reply_reddit_launch')
  })
})

describe('4. growth promote media --capture-before-after (QA isolation, 1280x720 screenshots, & graceful fallback)', () => {
  it('appends utm_source=qa without dropping existing query parameters and resolves Chrome path safely', () => {
    expect(buildQaIsolatedCaptureUrl('https://payoutcheck.com/tool?sample=1')).toBe(
      'https://payoutcheck.com/tool?sample=1&utm_source=qa',
    )

    const macDetected = resolvePromoteMediaChromePath({
      existsFn: (p) => p === MACOS_GOOGLE_CHROME_PATH,
      fallbackResolver: () => undefined,
    })
    expect(macDetected.path).toBe(MACOS_GOOGLE_CHROME_PATH)

    const missingExplicit = resolvePromoteMediaChromePath({
      explicitChromePath: '/no/such/chrome',
      existsFn: () => false,
    })
    expect(missingExplicit.path).toBeUndefined()
    expect(missingExplicit.explicit_missing).toBe(true)
  })

  it('supports --capture-before-after --dry-run with default .aisaas/media/<project>/ path and --output-dir override', async () => {
    const workDir = makeTempDir('aisaas-media-ba-dry-')
    const res = await runCli(
      [
        'growth', 'promote', 'media',
        '--url', 'https://payoutcheck.com',
        '--after-url', 'https://payoutcheck.com/sample-report',
        '--project', 'payoutcheck',
        '--capture-before-after',
        '--dry-run', '--json',
      ],
      { cwd: workDir },
    )
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as {
      out_dir: string
      capture_before_after: boolean
      before_after: {
        width: number
        height: number
        before_url: string
        after_url: string
        qa_headers: Record<string, string>
        before_path: string
        after_path: string
      }
      captured_assets: unknown[]
    }

    expect(data.capture_before_after).toBe(true)
    expect(data.out_dir).toBe(join(workDir, '.aisaas', 'media', 'payoutcheck'))
    expect(existsSync(data.out_dir)).toBe(false)
    expect(data.before_after).toMatchObject({
      width: 1280,
      height: 720,
      before_url: 'https://payoutcheck.com/?utm_source=qa',
      after_url: 'https://payoutcheck.com/sample-report?utm_source=qa',
      qa_headers: QA_ISOLATION_HEADERS,
    })
    expect(data.captured_assets).toEqual([])

    // --output-dir overrides default path
    const customOut = join(workDir, 'custom-shots')
    const customRes = await runCli(
      [
        'growth', 'promote', 'media',
        '--url', 'https://payoutcheck.com',
        '--capture-before-after',
        '--output-dir', customOut,
        '--dry-run', '--json',
      ],
      { cwd: workDir },
    )
    expect(customRes.exitCode).toBe(EXIT_CODES.OK)
    expect(JSON.parse(customRes.stdout).data.out_dir).toBe(customOut)
  })

  it('captures 1280x720 before & after PNGs via Playwright with X-AISaaS-QA: 1 and utm_source=qa', async () => {
    const outDir = join(makeTempDir('aisaas-media-pw-'), 'shots')
    const visitedUrls: string[] = []
    let capturedHeaders: Record<string, string> | undefined
    let capturedViewport: { width: number; height: number } | undefined

    const mockChromium: PromoteMediaPlaywrightChromiumLike = {
      launch: async () => ({
        newContext: async (opts) => {
          capturedHeaders = opts?.extraHTTPHeaders as Record<string, string>
          capturedViewport = opts?.viewport as { width: number; height: number }
          return {
            newPage: async () => ({
              goto: async (url: string) => {
                visitedUrls.push(url)
              },
              setContent: async () => {},
              content: async () => '<html><body><h1>PayoutCheck</h1><p>Clean output</p></body></html>',
              title: async () => 'PayoutCheck',
              url: () => visitedUrls[visitedUrls.length - 1] ?? 'https://payoutcheck.com/?utm_source=qa',
              screenshot: async (opts) => {
                const buf = Buffer.from('fake-png-bytes-1280x720')
                writeFileSync(String(opts.path), buf)
                return buf
              },
              setViewportSize: async () => {},
            }),
            close: async () => {},
          }
        },
        close: async () => {},
      }),
    }

    const res = await executePromoteMedia(
      {
        url: 'https://payoutcheck.com',
        afterUrl: 'https://payoutcheck.com/sample',
        outDir,
        dryRun: false,
        captureBeforeAfter: true,
      },
      {
        loadPlaywright: async () => mockChromium,
        existsFn: (p) => p === MACOS_GOOGLE_CHROME_PATH,
      },
    )

    expect(res.capture_status).toBe('captured')
    expect(capturedHeaders).toEqual({ 'X-AISaaS-QA': '1' })
    expect(capturedViewport).toEqual({ width: 1280, height: 720 })
    expect(visitedUrls).toEqual([
      'https://payoutcheck.com/?utm_source=qa',
      'https://payoutcheck.com/sample?utm_source=qa',
    ])
    expect(res.captured_assets).toHaveLength(2)
    expect(res.captured_assets[0]).toMatchObject({
      kind: 'before_screenshot',
      path: join(outDir, 'before-1280x720.png'),
      width: 1280,
      height: 720,
      bytes: Buffer.byteLength('fake-png-bytes-1280x720'),
    })
    expect(res.captured_assets[1]).toMatchObject({
      kind: 'after_screenshot',
      path: join(outDir, 'after-1280x720.png'),
      width: 1280,
      height: 720,
      bytes: Buffer.byteLength('fake-png-bytes-1280x720'),
    })
  })

  it('falls back cleanly to local Chrome CLI when Playwright is absent, and fails gracefully with actionable hint when no binary exists', async () => {
    const outDir = join(makeTempDir('aisaas-media-chrome-cli-'), 'shots')
    const chromeCalls: Array<{ chromePath: string; url: string; outputPath: string; width: number; height: number }> = []

    const cliRes = await executePromoteMedia(
      {
        url: 'https://payoutcheck.com',
        outDir,
        dryRun: false,
        captureBeforeAfter: true,
        chromePath: '/opt/chrome/chrome',
      },
      {
        loadPlaywright: async () => null,
        existsFn: (p) => p === '/opt/chrome/chrome',
        execChromeScreenshot: async (args) => {
          chromeCalls.push(args)
          writeFileSync(args.outputPath, Buffer.from('chrome-cli-png'))
        },
      },
    )
    expect(cliRes.capture_status).toBe('captured')
    expect(chromeCalls).toHaveLength(1)
    expect(chromeCalls[0]).toMatchObject({
      chromePath: '/opt/chrome/chrome',
      url: 'https://payoutcheck.com/?utm_source=qa',
      width: 1280,
      height: 720,
    })
    expect(cliRes.captured_assets).toEqual([
      {
        kind: 'before_screenshot',
        path: join(outDir, 'before-1280x720.png'),
        width: 1280,
        height: 720,
        bytes: Buffer.byteLength('chrome-cli-png'),
      },
    ])

    // Graceful failure when NO binary exists
    setTempEnv('PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH', undefined)
    setTempEnv('CHROME_BIN', undefined)
    const missingDir = join(makeTempDir('aisaas-media-no-chrome-'), 'shots')
    const unavailableRes = await executePromoteMedia(
      {
        url: 'https://payoutcheck.com',
        outDir: missingDir,
        dryRun: false,
        captureBeforeAfter: true,
      },
      {
        loadPlaywright: async () => null,
        existsFn: () => false,
        fallbackResolver: () => undefined,
      },
    )
    expect(unavailableRes.capture_status).toBe('chrome_unavailable')
    expect(unavailableRes.captured_assets).toEqual([])
    expect(unavailableRes.chrome_hint).toContain('--chrome-path')
    expect(unavailableRes.chrome_hint).toContain('playwright install chromium')
    expect(unavailableRes.notices.some((n) => n.includes('No local Chrome/Chromium'))).toBe(true)

    // Explicit missing --chrome-path via CLI fails gracefully (exit 0 with chrome_unavailable + hint)
    const explicitMissingCli = await runCli([
      'growth', 'promote', 'media',
      '--url', 'https://payoutcheck.com',
      '--capture-before-after',
      '--output-dir', join(makeTempDir('aisaas-media-bad-chrome-'), 'shots'),
      '--chrome-path', '/does/not/exist/chrome',
      '--json',
    ])
    expect(explicitMissingCli.exitCode).toBe(EXIT_CODES.OK)
    const missingData = JSON.parse(explicitMissingCli.stdout).data as {
      capture_status: string
      captured_assets: unknown[]
      chrome_hint: string
    }
    expect(missingData.capture_status).toBe('chrome_unavailable')
    expect(missingData.captured_assets).toEqual([])
    expect(missingData.chrome_hint).toContain('/does/not/exist/chrome')

    // Leaky --after-url is blocked by deterministic leak scanner
    const leakyAfter = await runCli([
      'growth', 'promote', 'media',
      '--url', 'https://payoutcheck.com',
      '--after-url', 'https://payoutcheck.com/sample#gf_ticket=secret999',
      '--capture-before-after',
      '--dry-run', '--json',
    ])
    expect(leakyAfter.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(leakyAfter.stdout).error.code).toBe('MEDIA_LEAK_DETECTED')
  })
})

describe('5. Progressive CLI schema registration & contract validity for all 10 new commands', () => {
  it('registers all 6 growth.publish.*, growth.review.weekly, and 3 discover.* automation commands in schema', async () => {
    const pubSchema = await runCli(['schema', 'growth publish', '--json'])
    expect(pubSchema.exitCode).toBe(EXIT_CODES.OK)
    const pubIds = (
      JSON.parse(pubSchema.stdout).data.commands as Array<{ id: string }>
    )
      .map((c) => c.id)
      .sort()
    expect(pubIds).toEqual([
      'growth.publish.adapters',
      'growth.publish.approve',
      'growth.publish.auto_draft',
      'growth.publish.cancel',
      'growth.publish.list',
      'growth.publish.qa_check',
      'growth.publish.run_due',
      'growth.publish.schedule',
      'growth.publish.sync_metrics',
    ])

    const revSchema = await runCli(['schema', 'growth review', '--json'])
    expect(revSchema.exitCode).toBe(EXIT_CODES.OK)
    const revIds = (
      JSON.parse(revSchema.stdout).data.commands as Array<{ id: string }>
    ).map((c) => c.id)
    expect(revIds).toEqual(['growth.review.weekly'])

    const leadSchema = await runCli(['schema', 'discover lead', '--json'])
    expect(leadSchema.exitCode).toBe(EXIT_CODES.OK)
    const leadIds = (
      JSON.parse(leadSchema.stdout).data.commands as Array<{ id: string }>
    )
      .map((c) => c.id)
      .sort()
    expect(leadIds).toEqual([
      'discover.lead.add',
      'discover.lead.harvest',
      'discover.lead.list',
      'discover.lead.prune_noise',
      'discover.lead.update',
    ])

    const smokeSchema = await runCli(['schema', 'discover smoke-test', '--json'])
    expect(smokeSchema.exitCode).toBe(EXIT_CODES.OK)
    const smokeIds = (
      JSON.parse(smokeSchema.stdout).data.commands as Array<{ id: string }>
    )
      .map((c) => c.id)
      .sort()
    expect(smokeIds).toEqual([
      'discover.smoke_test.create',
      'discover.smoke_test.evaluate',
      'discover.smoke_test.lifecycle_tick',
      'discover.smoke_test.list',
      'discover.smoke_test.status',
      'discover.smoke_test.touch',
      'discover.smoke_test.verify',
    ])
  })
})
