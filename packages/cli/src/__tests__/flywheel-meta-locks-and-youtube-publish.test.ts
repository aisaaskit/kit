import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliEnvelopeSchema, EXIT_CODES } from '@aisaaskit/contracts'
import {
  PUBLISH_PLATFORMS,
  classifyActiveLocks,
  generatePromotionKit,
  isExperimentWindowLock,
  resolvePublishPlatformPolicy,
  runCli,
  type MetaNextReport,
} from '../index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '../../../..')
const CONSOLE_URL = 'https://console.flywheel.test'
const CONSOLE_TOKEN = 'tok_flywheel_test_123'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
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

describe('1. ops meta next: separate active experiment observation-window locks vs operational locks', () => {
  it('classifies experiment-lifecycle & experiment:* locks separately from agent/deploy/manual locks', () => {
    const expByRunner = {
      lock_key: 'canary_mutex:dtcshield:production',
      kind: 'canary_mutex',
      project_id: 'dtcshield',
      env: 'production',
      holder_runner_id: 'experiment-lifecycle',
      holder_agent_id: 'experiment:exp-0683d8aecf2c',
      expires_at: '2027-01-03T00:00:00Z',
    }
    const expByAgent = {
      lock_key: 'canary_mutex:winterarccontract:production',
      kind: 'canary_mutex',
      project_id: 'winterarccontract',
      env: 'production',
      holder_runner_id: 'console-cron',
      holder_agent_id: 'experiment:exp-wac-2027',
      expires_at: '2027-01-07T00:00:00Z',
    }
    const manualCanaryLock = {
      lock_key: 'canary_mutex:anglecue:production',
      kind: 'canary_mutex',
      project_id: 'anglecue',
      env: 'production',
      holder_runner_id: 'runner-01',
      holder_agent_id: 'agy-neon-high',
    }
    const deployLock = {
      lock_key: 'deploy:listvaro:production',
      kind: 'deploy_lock',
      project_id: 'listvaro',
      env: 'production',
      holder_runner_id: 'runner-01',
      holder_agent_id: 'agy-deploy-01',
    }

    expect(isExperimentWindowLock(expByRunner)).toBe(true)
    expect(isExperimentWindowLock(expByAgent)).toBe(true)
    expect(isExperimentWindowLock(manualCanaryLock)).toBe(false)
    expect(isExperimentWindowLock(deployLock)).toBe(false)

    const classified = classifyActiveLocks([expByRunner, expByAgent, manualCanaryLock, deployLock])
    expect(classified.active).toBe(4)
    expect(classified.experiment_window_count).toBe(2)
    expect(classified.operational_count).toBe(2)
    expect(classified.experiment_window_locks.map((l) => l.experiment_id)).toEqual([
      'exp-0683d8aecf2c',
      'exp-wac-2027',
    ])
    expect(classified.operational_locks.map((l) => l.lock_key)).toEqual([
      'canary_mutex:anglecue:production',
      'deploy:listvaro:production',
    ])
  })

  it('does NOT trigger active_cloud_locks friction alert when only routine 14d experiment window locks are active', async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (url.pathname === '/v1/control/cluster/breakers') {
        res.end(JSON.stringify({ ok: true, breakers: [] }))
        return
      }
      if (url.pathname === '/v1/control/cron/jobs') {
        res.end(JSON.stringify({ ok: true, jobs: [] }))
        return
      }
      if (url.pathname === '/v1/control/tickets') {
        res.end(JSON.stringify({ ok: true, tickets: [] }))
        return
      }
      if (url.pathname === '/v1/control/locks') {
        res.end(
          JSON.stringify({
            ok: true,
            locks: [
              {
                lock_key: 'canary_mutex:dtcshield:production',
                kind: 'canary_mutex',
                project_id: 'dtcshield',
                env: 'production',
                holder_runner_id: 'experiment-lifecycle',
                holder_agent_id: 'experiment:exp-0683d8aecf2c',
                expires_at: '2027-01-03T00:00:00Z',
              },
              {
                lock_key: 'canary_mutex:winterarccontract:production',
                kind: 'canary_mutex',
                project_id: 'winterarccontract',
                env: 'production',
                holder_runner_id: 'experiment-lifecycle',
                holder_agent_id: 'experiment:exp-wac-14d',
                expires_at: '2027-01-07T00:00:00Z',
              },
            ],
          }),
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const res = await runCli([
        'ops', 'meta', 'next',
        '--env', 'production',
        '--dir', REPO_ROOT,
        '--url', baseUrl,
        '--token', CONSOLE_TOKEN,
        '--allow-insecure-http',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as MetaNextReport
      expect(data.signals.locks.active).toBe(2)
      expect(data.signals.locks.experiment_window_count).toBe(2)
      expect(data.signals.locks.operational_count).toBe(0)
      expect(data.signals.locks.experiment_window_locks).toHaveLength(2)
      expect(data.signals.locks.operational_locks).toHaveLength(0)
      expect(data.proposals.some((p) => p.id === 'active_cloud_locks')).toBe(false)
    } finally {
      server.close()
    }
  })

  it('triggers active_cloud_locks ONLY for operational locks when both experiment and operational locks are active', async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (url.pathname === '/v1/control/cluster/breakers') {
        res.end(JSON.stringify({ ok: true, breakers: [] }))
        return
      }
      if (url.pathname === '/v1/control/cron/jobs') {
        res.end(JSON.stringify({ ok: true, jobs: [] }))
        return
      }
      if (url.pathname === '/v1/control/tickets') {
        res.end(JSON.stringify({ ok: true, tickets: [] }))
        return
      }
      if (url.pathname === '/v1/control/locks') {
        res.end(
          JSON.stringify({
            ok: true,
            locks: [
              {
                lock_key: 'canary_mutex:dtcshield:production',
                kind: 'canary_mutex',
                project_id: 'dtcshield',
                env: 'production',
                holder_runner_id: 'experiment-lifecycle',
                holder_agent_id: 'experiment:exp-0683d8aecf2c',
              },
              {
                lock_key: 'deploy:anglecue:production',
                kind: 'deploy_lock',
                project_id: 'anglecue',
                env: 'production',
                holder_runner_id: 'runner-01',
                holder_agent_id: 'agy-neon-high',
              },
            ],
          }),
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found' }))
    })

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const res = await runCli([
        'ops', 'meta', 'next',
        '--env', 'production',
        '--dir', REPO_ROOT,
        '--url', baseUrl,
        '--token', CONSOLE_TOKEN,
        '--allow-insecure-http',
        '--json',
      ])
      expect(res.exitCode).toBe(EXIT_CODES.OK)
      const data = JSON.parse(res.stdout).data as MetaNextReport
      expect(data.signals.locks.active).toBe(2)
      expect(data.signals.locks.experiment_window_count).toBe(1)
      expect(data.signals.locks.operational_count).toBe(1)

      const lockProposal = data.proposals.find((p) => p.id === 'active_cloud_locks')
      expect(lockProposal).toBeDefined()
      expect(lockProposal?.evidence_count).toBe(1)
      expect(lockProposal?.symptom).toContain('deploy:anglecue:production')
      expect(lockProposal?.symptom).not.toContain('canary_mutex:dtcshield:production')
      expect(lockProposal?.symptom).toContain('1 active experiment observation-window lock(s) excluded')
    } finally {
      server.close()
    }
  })
})

describe('2. YouTube platform parity in growth publish & growth promote kit', () => {
  it('supports youtube (L1_delayed) and youtube_draft (A4_human_approval) with --media and --media-urls', async () => {
    expect(PUBLISH_PLATFORMS).toContain('youtube')
    expect(PUBLISH_PLATFORMS).toContain('youtube_draft')

    expect(resolvePublishPlatformPolicy('youtube')).toEqual({
      platform: 'youtube',
      autonomy_level: 'L1_delayed',
      requires_human_approval: false,
      is_official_api: true,
    })
    expect(resolvePublishPlatformPolicy('youtube_draft')).toEqual({
      platform: 'youtube_draft',
      autonomy_level: 'A4_human_approval',
      requires_human_approval: true,
      is_official_api: false,
    })

    // Dry-run with --media alias for youtube
    const dryRes = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'dtcshield',
      '--platform', 'youtube',
      '--title', 'DTCShield 20s FDA Claim Audit Demo',
      '--body', 'Check Shopify supplement pages before ads get rejected: https://dtcshield.com/?utm_source=youtube&ak_pl=sched_youtube',
      '--tracked-url', 'https://dtcshield.com/?utm_source=youtube&ak_pl=sched_youtube',
      '--media', 'https://cdn.dtcshield.com/videos/demo-16x9.mp4',
      '--dry-run',
      '--json',
    ])
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    const dryEnv = CliEnvelopeSchema.parse(JSON.parse(dryRes.stdout))
    const dryData = dryEnv.data as {
      autonomy_level: string
      payload: { platform: string; media_urls: string[]; autonomy_level: string }
    }
    expect(dryData.autonomy_level).toBe('L1_delayed')
    expect(dryData.payload.platform).toBe('youtube')
    expect(dryData.payload.media_urls).toEqual(['https://cdn.dtcshield.com/videos/demo-16x9.mp4'])

    // Live POST for youtube_draft with --media-urls
    const postedBodies: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : {}
        if (url.pathname === '/v1/control/publish-schedules' && init?.method === 'POST') {
          postedBodies.push(body)
          return Response.json({
            schedule_id: 'sched_yt_draft_1',
            platform: body.platform,
            autonomy_level: body.autonomy_level,
            status: 'awaiting_a4',
          })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const liveRes = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'dtcshield',
      '--platform', 'youtube_draft',
      '--title', 'DTCShield Shorts Demo #shorts',
      '--body', 'Run a zero-login compliance check in seconds: https://dtcshield.com/?utm_source=youtube&ak_pl=sched_youtube',
      '--media-urls', 'https://cdn.dtcshield.com/videos/short-9x16.mp4',
      '--env', 'production',
      '--url', CONSOLE_URL,
      '--token', CONSOLE_TOKEN,
      '--json',
    ])
    expect(liveRes.exitCode).toBe(EXIT_CODES.OK)
    expect(postedBodies).toHaveLength(1)
    expect(postedBodies[0]).toMatchObject({
      project_id: 'dtcshield',
      platform: 'youtube_draft',
      autonomy_level: 'A4_human_approval',
      media_urls: ['https://cdn.dtcshield.com/videos/short-9x16.mp4'],
    })

    // Rejects non-HTTPS / local media URLs for youtube
    const badMediaRes = await runCli([
      'growth', 'publish', 'schedule',
      '--project', 'dtcshield',
      '--platform', 'youtube',
      '--title', 'Bad Media URL Demo',
      '--media', 'http://localhost:8787/demo.mp4',
      '--dry-run',
      '--json',
    ])
    expect(badMediaRes.exitCode).toBe(EXIT_CODES.INVALID_ARGS)
    expect(JSON.parse(badMediaRes.stdout).error.code).toBe('INVALID_MEDIA_URL')

    // Rejects YouTube title > 100 chars in qa-check
    const qaTooLong = await runCli([
      'growth', 'publish', 'qa-check',
      '--platform', 'youtube',
      '--title', 'A'.repeat(105),
      '--body', 'This is a valid YouTube description with enough words to pass length checks cleanly.',
      '--media', 'https://cdn.dtcshield.com/demo.mp4',
      '--json',
    ])
    expect(qaTooLong.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(qaTooLong.stdout).data.failed_gates).toContain('gate_1_title_length')
  })

  it('growth promote kit includes youtube & youtube_shorts metadata (title <=95, utm_source=youtube&ak_pl=sched_youtube, video & publish commands)', async () => {
    const dir = makeTempDir('aisaas-kit-youtube-')
    writeFileSync(
      join(dir, 'aisaas.json'),
      JSON.stringify({
        project_id: 'dtcshield',
        name: 'DTCShield',
        domain: 'dtcshield.com',
        site_type: 'ai_tool',
        description:
          'Instant FDA & Meta Health compliance checker for Shopify supplement brands with zero login required.',
      }),
      'utf8',
    )

    const res = await runCli(['growth', 'promote', 'kit', '--dir', dir, '--campaign', 'yt-launch', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const parsed = CliEnvelopeSchema.parse(JSON.parse(res.stdout))
    const data = parsed.data as ReturnType<typeof generatePromotionKit>

    expect(data.utm_links.youtube).toContain('utm_source=youtube')
    expect(data.utm_links.youtube).toContain('ak_pl=sched_youtube')
    expect(data.utm_links.youtube_shorts).toContain('utm_source=youtube')
    expect(data.utm_links.youtube_shorts).toContain('ak_pl=sched_youtube')

    const yt = data.assets.youtube as {
      aspect: string
      title: string
      within_95: boolean
      tracked_url: string
      description: string
      render_command: string
      publish_command: string
    }
    const ytShorts = data.assets.youtube_shorts as {
      aspect: string
      title: string
      within_95: boolean
      tracked_url: string
      description: string
      render_command: string
      publish_command: string
    }

    expect(yt.aspect).toBe('16:9')
    expect(yt.title.length).toBeLessThanOrEqual(95)
    expect(yt.within_95).toBe(true)
    expect(yt.description).toContain('utm_source=youtube')
    expect(yt.description).toContain('ak_pl=sched_youtube')
    expect(yt.render_command).toContain('aisaaskit growth promote video')
    expect(yt.render_command).toContain('--aspect 16:9')
    expect(yt.publish_command).toContain('aisaaskit growth publish schedule --project dtcshield --platform youtube')
    expect(yt.publish_command).toContain('--media')

    expect(ytShorts.aspect).toBe('9:16')
    expect(ytShorts.title.length).toBeLessThanOrEqual(95)
    expect(ytShorts.within_95).toBe(true)
    expect(ytShorts.title).toContain('#shorts')
    expect(ytShorts.description).toContain('utm_source=youtube')
    expect(ytShorts.description).toContain('ak_pl=sched_youtube')
    expect(ytShorts.render_command).toContain('aisaaskit growth promote video')
    expect(ytShorts.render_command).toContain('--aspect 9:16')
    expect(ytShorts.publish_command).toContain('aisaaskit growth publish schedule --project dtcshield --platform youtube')
    expect(ytShorts.publish_command).toContain('--media')

    expect(data.next_steps.some((s) => s.includes('growth promote video') && s.includes('--aspect 16:9') && s.includes('--aspect 9:16'))).toBe(true)
    expect(data.next_steps.some((s) => s.includes('growth publish schedule') && s.includes('--platform youtube') && s.includes('--media'))).toBe(true)
  })
})
