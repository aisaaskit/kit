import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../index.js'
import {
  buildBlindAuditChecklist,
  executePromoteVideo,
  resolveVideoBinaryPath,
  runVideoGate,
  validatePreheatHandoffPreShoot,
  type VideoExecFn,
} from '../services/growth/promote/index.js'
import { buildPreheatHandoff } from '../services/discover/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

function makeValidPreheatHandoff(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    schema_version: 'preheat-handoff.v1',
    project_id: 'my-app',
    title: 'My App Workflow Audit',
    live_url: 'https://example.com/early-access/my-app',
    capture_target_url: 'https://example.com/early-access/my-app?utm_source=qa',
    verification: {
      overall_status: 'verified',
    },
    video_seed: {
      hook_variants: ['Cut weekly triage time from 45m to 60s'],
      key_numbers: ['60s preview', 'Zero OAuth setup'],
      boundary_disclaimer: 'Metrics reflect sample workflow timing on synthetic test data.',
      cta: 'Try My App live',
    },
    ...overrides,
  }
}

describe('growth promote video & video-gate deterministic pipeline', () => {
  it('validatePreheatHandoffPreShoot accepts verified v1/v2 handoffs and rejects unverified or non-QA-isolated targets', () => {
    const passV1 = validatePreheatHandoffPreShoot(makeValidPreheatHandoff())
    expect(passV1.ok).toBe(true)
    expect(passV1.verdict).toBe('pass')
    expect(passV1.failed_checks).toEqual([])
    expect(passV1.normalized?.hook_variants).toEqual(['Cut weekly triage time from 45m to 60s'])

    const passV2Internal = validatePreheatHandoffPreShoot(
      makeValidPreheatHandoff({
        schema_version: 'preheat-handoff.v2',
        capture_target_url: 'https://example.com/early-access/my-app?utm_source=internal&ref=shoot',
      }),
    )
    expect(passV2Internal.ok).toBe(true)
    expect(passV2Internal.verdict).toBe('pass')

    const failUnverified = validatePreheatHandoffPreShoot(
      makeValidPreheatHandoff({
        verification: { overall_status: 'failed' },
      }),
    )
    expect(failUnverified.ok).toBe(false)
    expect(failUnverified.verdict).toBe('fail')
    expect(failUnverified.failed_checks).toContain('verification_verified')

    const failNoQaUtm = validatePreheatHandoffPreShoot(
      makeValidPreheatHandoff({
        capture_target_url: 'https://example.com/early-access/my-app?utm_source=twitter',
      }),
    )
    expect(failNoQaUtm.ok).toBe(false)
    expect(failNoQaUtm.failed_checks).toContain('capture_target_url_qa_isolated')

    const failHttpAndMissingSeed = validatePreheatHandoffPreShoot({
      schema_version: 'preheat-handoff.v1',
      live_url: 'http://localhost:3000/test',
      capture_target_url: 'https://example.com/app',
      verification: { overall_status: 'verified' },
      video_seed: {
        hook_variants: [],
        key_numbers: [],
        boundary_disclaimer: '   ',
      },
    })
    expect(failHttpAndMissingSeed.ok).toBe(false)
    expect(failHttpAndMissingSeed.failed_checks).toEqual(
      expect.arrayContaining([
        'live_url_https',
        'capture_target_url_qa_isolated',
        'video_seed_hook_variants',
        'video_seed_key_numbers',
        'video_seed_boundary_disclaimer',
      ]),
    )
  })

  it('runVideoGate enforces codec, aspect, duration, faststart, blackdetect, and audio volume via injectable execFn', async () => {
    const fakeFile = '/tmp/mock-promo-9x16.mp4'
    const baseProbe = {
      format: {
        format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
        duration: '20.000000',
        size: '250000',
        bit_rate: '100000',
      },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          pix_fmt: 'yuv420p',
          width: 1080,
          height: 1920,
          avg_frame_rate: '30/1',
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
        },
      ],
    }

    const loudExec: VideoExecFn = async (_bin, args) => {
      if (args.includes('-show_streams')) {
        return { stdout: JSON.stringify(baseProbe), stderr: '' }
      }
      if (args.some((a) => a.includes('volumedetect'))) {
        return { stdout: '', stderr: '[Parsed_volumedetect_0] mean_volume: -18.5 dB\n' }
      }
      return { stdout: '', stderr: '' }
    }

    const passWithAudio = await runVideoGate({
      filePath: fakeFile,
      aspect: '9:16',
      requireAudio: true,
      execFn: loudExec,
      existsFn: () => true,
      statFn: () => ({ size: 250_000 }),
    })
    expect(passWithAudio.ok).toBe(true)
    expect(passWithAudio.verdict).toBe('pass')
    expect(passWithAudio.probe.audio_mean_volume_db).toBe(-18.5)
    expect(passWithAudio.failed_gates).toEqual([])

    const silentAudioExec: VideoExecFn = async (_bin, args) => {
      if (args.includes('-show_streams')) {
        return { stdout: JSON.stringify(baseProbe), stderr: '' }
      }
      if (args.some((a) => a.includes('volumedetect'))) {
        return { stdout: '', stderr: '[Parsed_volumedetect_0] mean_volume: -72.0 dB\n' }
      }
      return { stdout: '', stderr: '' }
    }

    const failSilentAudio = await runVideoGate({
      filePath: fakeFile,
      aspect: '9:16',
      requireAudio: true,
      execFn: silentAudioExec,
      existsFn: () => true,
      statFn: () => ({ size: 250_000 }),
    })
    expect(failSilentAudio.ok).toBe(false)
    expect(failSilentAudio.failed_gates).toEqual(['audio_track_check'])

    const checklist = buildBlindAuditChecklist({
      title: 'My App',
      aspect: '9:16',
      liveUrl: 'https://example.com',
    })
    expect(checklist.spoiler_free).toBe(true)
    expect(checklist.checks.map((c) => c.id)).toEqual([
      'title_poster_click_intent',
      'opening_hook_retention_0_3s',
      'before_after_visual_proof',
      'no_leaked_tokens_or_pii',
      'cta_and_number_parity',
    ])
  })

  it('growth promote video supports --dry-run (0 disk writes) and hard-fails on unverified handoff or secret leaks', async () => {
    const workDir = makeTempDir('aisaas-video-dry-')
    const outDir = join(workDir, 'out')

    // 1. Clean --dry-run writes nothing
    const dryRes = await runCli(
      [
        'growth',
        'promote',
        'video',
        '--url',
        'https://example.com/tool',
        '--project',
        'my-app',
        '--title',
        'My App',
        '--hook',
        'Cut manual review time in half',
        '--cta',
        'Try My App free',
        '--aspect',
        '9:16',
        '--duration',
        '20',
        '--out-dir',
        outDir,
        '--dry-run',
        '--json',
      ],
      { cwd: workDir },
    )
    expect(dryRes.exitCode).toBe(EXIT_CODES.OK)
    expect(existsSync(outDir)).toBe(false)
    const dryData = JSON.parse(dryRes.stdout).data as {
      schema_version: string
      rendered: boolean
      status: string
      leak_scan: { clean: boolean }
      blind_audit_checklist: { checks: unknown[] }
    }
    expect(dryData.schema_version).toBe('video-handoff.v1')
    expect(dryData.rendered).toBe(false)
    expect(dryData.status).toBe('dry_run')
    expect(dryData.leak_scan.clean).toBe(true)
    expect(dryData.blind_audit_checklist.checks).toHaveLength(5)

    // 2. Reject #gf_ticket= leak in URL
    const ticketLeakRes = await runCli(
      [
        'growth',
        'promote',
        'video',
        '--url',
        'https://example.com/tool#gf_ticket=secret_session_99',
        '--dry-run',
        '--json',
      ],
      { cwd: workDir },
    )
    expect(ticketLeakRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(ticketLeakRes.stdout).error?.code).toBe('MEDIA_LEAK_DETECTED')

    // 3. Reject sk-live-... token leak in hook
    const keyLeakRes = await runCli(
      [
        'growth',
        'promote',
        'video',
        '--url',
        'https://example.com/tool',
        '--hook',
        'Use key sk-live1234567890abcdef1234 in prod',
        '--dry-run',
        '--json',
      ],
      { cwd: workDir },
    )
    expect(keyLeakRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(keyLeakRes.stdout).error?.code).toBe('MEDIA_LEAK_DETECTED')

    // 4. Reject unverified preheat-handoff before shooting
    const badHandoffPath = join(workDir, 'bad-handoff.json')
    writeFileSync(
      badHandoffPath,
      JSON.stringify(
        makeValidPreheatHandoff({
          verification: { overall_status: 'pending' },
          capture_target_url: 'https://example.com/early-access/my-app',
        }),
      ),
      'utf8',
    )
    const badHandoffRes = await runCli(
      ['growth', 'promote', 'video', '--handoff', badHandoffPath, '--dry-run', '--json'],
      { cwd: workDir },
    )
    expect(badHandoffRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(JSON.parse(badHandoffRes.stdout).error?.code).toBe('PREHEAT_HANDOFF_REJECTED')
  })

  it(
    'renders a real 9:16 1080x1920 18s MP4 + poster.png + contact-strip.png via FFmpeg and passes growth promote video-gate',
    async () => {
      const workDir = makeTempDir('aisaas-video-e2e-')
      const outDir = join(workDir, 'rendered')
      const reviewDir = join(workDir, 'review')
      const handoffPath = join(workDir, 'preheat-handoff.json')
      writeFileSync(handoffPath, JSON.stringify(makeValidPreheatHandoff(), null, 2), 'utf8')

      // Also generate two real synthetic PNGs to exercise --before-image / --after-image composition
      const ffmpegBin = resolveVideoBinaryPath('ffmpeg')
      const beforePng = join(workDir, 'before.png')
      const afterPng = join(workDir, 'after.png')
      execFileSync(
        ffmpegBin,
        [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=#334155:s=1280x720:d=0.1,drawbox=x=80:y=80:w=1120:h=560:color=#f59e0b@0.8:t=fill',
          '-frames:v',
          '1',
          beforePng,
        ],
        { stdio: 'pipe' },
      )
      execFileSync(
        ffmpegBin,
        [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=#0f766e:s=1280x720:d=0.1,drawbox=x=80:y=80:w=1120:h=560:color=#10b981@0.9:t=fill',
          '-frames:v',
          '1',
          afterPng,
        ],
        { stdio: 'pipe' },
      )

      const renderRes = await runCli(
        [
          'growth',
          'promote',
          'video',
          '--handoff',
          handoffPath,
          '--before-image',
          beforePng,
          '--after-image',
          afterPng,
          '--aspect',
          '9:16',
          '--duration',
          '18',
          '--out-dir',
          outDir,
          '--render',
          '--json',
        ],
        { cwd: workDir },
      )
      expect(renderRes.exitCode, renderRes.stdout || renderRes.stderr).toBe(EXIT_CODES.OK)

      const renderEnv = JSON.parse(renderRes.stdout) as {
        ok: boolean
        verdict: string
        data: {
          schema_version: string
          rendered: boolean
          mp4_path: string
          poster_path: string
          contact_strip_path: string
          handoff_json_path: string
          leak_scan: { clean: boolean }
          video_gate: {
            ok: boolean
            verdict: string
            probe: {
              width: number
              height: number
              codec: string
              pix_fmt: string
              duration_sec: number
              fps: number
              moov_before_mdat: boolean | null
              size_bytes: number
            }
            failed_gates: string[]
          }
          blind_audit_checklist: { checks: unknown[] }
        }
      }

      expect(renderEnv.ok).toBe(true)
      expect(renderEnv.verdict).toBe('passed')
      expect(renderEnv.data.schema_version).toBe('video-handoff.v1')
      expect(renderEnv.data.rendered).toBe(true)
      expect(renderEnv.data.leak_scan.clean).toBe(true)
      expect(renderEnv.data.video_gate.ok).toBe(true)
      expect(renderEnv.data.video_gate.verdict).toBe('pass')
      expect(renderEnv.data.video_gate.failed_gates).toEqual([])
      expect(renderEnv.data.video_gate.probe.width).toBe(1080)
      expect(renderEnv.data.video_gate.probe.height).toBe(1920)
      expect(renderEnv.data.video_gate.probe.codec).toBe('h264')
      expect(renderEnv.data.video_gate.probe.pix_fmt).toBe('yuv420p')
      expect(renderEnv.data.video_gate.probe.duration_sec).toBeGreaterThanOrEqual(17.5)
      expect(renderEnv.data.video_gate.probe.duration_sec).toBeLessThanOrEqual(18.5)
      expect(renderEnv.data.video_gate.probe.fps).toBeGreaterThanOrEqual(20)
      expect(renderEnv.data.video_gate.probe.moov_before_mdat).toBe(true)
      expect(renderEnv.data.video_gate.probe.size_bytes).toBeGreaterThan(10_240)

      expect(existsSync(renderEnv.data.mp4_path)).toBe(true)
      expect(existsSync(renderEnv.data.poster_path)).toBe(true)
      expect(existsSync(renderEnv.data.contact_strip_path)).toBe(true)
      expect(existsSync(renderEnv.data.handoff_json_path)).toBe(true)
      expect(statSync(renderEnv.data.poster_path).size).toBeGreaterThan(1_000)
      expect(statSync(renderEnv.data.contact_strip_path).size).toBeGreaterThan(1_000)
      expect(JSON.parse(readFileSync(renderEnv.data.handoff_json_path, 'utf8')).schema_version).toBe(
        'video-handoff.v1',
      )

      // Standalone `growth promote video-gate` against the rendered MP4 + verified handoff
      const gateRes = await runCli(
        [
          'growth',
          'promote',
          'video-gate',
          '--file',
          renderEnv.data.mp4_path,
          '--aspect',
          '9:16',
          '--handoff',
          handoffPath,
          '--extract-review-frames',
          '--out-dir',
          reviewDir,
          '--json',
        ],
        { cwd: workDir },
      )
      expect(gateRes.exitCode, gateRes.stdout || gateRes.stderr).toBe(EXIT_CODES.OK)
      const gateEnv = JSON.parse(gateRes.stdout) as {
        ok: boolean
        verdict: string
        data: {
          ok: boolean
          verdict: string
          failed_gates: string[]
          handoff_validation: { ok: boolean }
          review_artifacts: { poster_path: string; contact_strip_path: string }
          blind_audit_checklist: { checks: unknown[] }
        }
      }
      expect(gateEnv.ok).toBe(true)
      expect(gateEnv.verdict).toBe('passed')
      expect(gateEnv.data.verdict).toBe('pass')
      expect(gateEnv.data.failed_gates).toEqual([])
      expect(gateEnv.data.handoff_validation.ok).toBe(true)
      expect(existsSync(gateEnv.data.review_artifacts.poster_path)).toBe(true)
      expect(existsSync(gateEnv.data.review_artifacts.contact_strip_path)).toBe(true)
      expect(gateEnv.data.blind_audit_checklist.checks).toHaveLength(5)
    },
    90_000,
  )

  it(
    'growth promote video-gate exits 7 and catches duration_window + no_black_frame_collapse on a 3s all-black MP4',
    async () => {
      const workDir = makeTempDir('aisaas-video-black-')
      const blackMp4 = join(workDir, 'black-3s.mp4')
      const ffmpegBin = resolveVideoBinaryPath('ffmpeg')

      execFileSync(
        ffmpegBin,
        [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=black:s=1080x1920:r=24:d=3',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          '-an',
          blackMp4,
        ],
        { stdio: 'pipe' },
      )
      expect(existsSync(blackMp4)).toBe(true)

      const res = await runCli(
        ['growth', 'promote', 'video-gate', '--file', blackMp4, '--aspect', '9:16', '--json'],
        { cwd: workDir },
      )
      expect(res.exitCode).toBe(EXIT_CODES.GATE_FAILED)

      const env = JSON.parse(res.stdout) as {
        ok: boolean
        verdict: string
        error: { code: string; exit_code: number }
        data: {
          ok: boolean
          verdict: string
          failed_gates: string[]
          black_segments: Array<{ duration_sec: number }>
        }
      }
      expect(env.ok).toBe(false)
      expect(env.verdict).toBe('failed')
      expect(env.error.code).toBe('VIDEO_GATE_FAILED')
      expect(env.error.exit_code).toBe(EXIT_CODES.GATE_FAILED)
      expect(env.data.verdict).toBe('fail')
      expect(env.data.failed_gates).toContain('duration_window')
      expect(env.data.failed_gates).toContain('no_black_frame_collapse')
      expect(env.data.black_segments.length).toBeGreaterThanOrEqual(1)
    },
    60_000,
  )

  it(
    'renders a 16:9 1280x720 8s demo clip with 2x2 contact-strip and rejects aspect mismatch when checked against 9:16',
    async () => {
      const workDir = makeTempDir('aisaas-video-16x9-')
      const outDir = join(workDir, 'out-16x9')

      const renderRes = await runCli(
        [
          'growth',
          'promote',
          'video',
          '--url',
          'https://example.com/demo',
          '--title',
          'My App 16x9 Demo',
          '--hook',
          'Instant validation in 8 seconds',
          '--aspect',
          '16:9',
          '--duration',
          '8',
          '--out-dir',
          outDir,
          '--render',
          '--json',
        ],
        { cwd: workDir },
      )
      expect(renderRes.exitCode, renderRes.stdout || renderRes.stderr).toBe(EXIT_CODES.OK)
      const data = JSON.parse(renderRes.stdout).data as {
        mp4_path: string
        review_artifacts: { contact_strip_layout: string; poster_bytes: number; contact_strip_bytes: number }
        video_gate: {
          ok: boolean
          probe: { width: number; height: number; duration_sec: number }
        }
      }
      expect(data.video_gate.ok).toBe(true)
      expect(data.video_gate.probe.width).toBe(1280)
      expect(data.video_gate.probe.height).toBe(720)
      expect(data.review_artifacts.contact_strip_layout).toBe('2x2')
      expect(data.review_artifacts.poster_bytes).toBeGreaterThan(1_000)
      expect(data.review_artifacts.contact_strip_bytes).toBeGreaterThan(1_000)

      // Checking a 16:9 clip against --aspect 9:16 must fail resolution_and_aspect & duration_window
      const mismatchRes = await runCli(
        ['growth', 'promote', 'video-gate', '--file', data.mp4_path, '--aspect', '9:16', '--json'],
        { cwd: workDir },
      )
      expect(mismatchRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
      const mismatchData = JSON.parse(mismatchRes.stdout).data as { failed_gates: string[] }
      expect(mismatchData.failed_gates).toContain('resolution_and_aspect')
      expect(mismatchData.failed_gates).toContain('duration_window')
    },
    90_000,
  )

  it('registers growth.promote.video and growth.promote.video_gate cleanly under `schema "growth promote"`', async () => {
    const res = await runCli(['schema', 'growth promote', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.OK)
    const data = JSON.parse(res.stdout).data as {
      commands?: Array<{ id: string; path: string | string[] }>
      items?: Array<{ id: string; path: string | string[] }>
    }
    const list = data.commands ?? data.items ?? []
    const byId = new Map(list.map((c) => [c.id, c]))

    const normalizePath = (p: string | string[] | undefined) =>
      Array.isArray(p) ? p.join(' ') : p

    expect(normalizePath(byId.get('growth.promote.video')?.path)).toBe('growth promote video')
    expect(normalizePath(byId.get('growth.promote.video_gate')?.path)).toBe(
      'growth promote video-gate',
    )
  })

  it('bridges buildPreheatHandoff (preheat-handoff.v1) directly into validatePreheatHandoffPreShoot & executePromoteVideo with cta_line and screenshots', async () => {
    const workDir = makeTempDir('aisaas-handoff-bridge-')
    const beforePng = join(workDir, 'desktop-before.png')
    const afterPng = join(workDir, 'desktop-after.png')
    writeFileSync(beforePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    writeFileSync(afterPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

    const handoff = buildPreheatHandoff({
      smokeId: 'smk-bridge-001',
      slug: 'my-tool',
      title: 'My Tool Early Access',
      liveUrl: 'https://example.com/early-access/my-tool',
      htmlCheck: {
        ok: true,
        requested_url: 'https://example.com/early-access/my-tool?utm_source=qa&utm_medium=preheat_verify',
        final_url: 'https://example.com/early-access/my-tool?utm_source=qa&utm_medium=preheat_verify',
        http_status: 200,
        title: 'My Tool Early Access',
        h1: 'My Tool Early Access',
        robots_content: 'noindex,nofollow',
        robots_noindex: true,
        allow_indexed: false,
        robots_ok: true,
        og_image: {
          url: 'https://example.com/og/my-tool.png',
          checked: true,
          http_status: 200,
          content_type: 'image/png',
          ok: true,
          source: 'meta_og',
        },
        hero_image: {
          url: null,
          checked: false,
          http_status: null,
          content_type: null,
          ok: true,
          source: 'none_required',
        },
        has_form: true,
        has_interactive_cta: true,
        has_form_or_cta: true,
        utm_preserved: true,
        leak_scan: { clean: true, findings: [], checked_locations: [] },
        extracted_numbers: ['3-second browser check', 'Zero login required'],
        failures: [],
      },
      browserCheck: {
        ok: true,
        target_url: 'https://example.com/early-access/my-tool?utm_source=qa',
        qa_headers: { 'X-AISaaS-QA': '1' },
        utm_preserved: true,
        screenshots: {
          desktop_before: beforePng,
          desktop_after: afterPng,
          mobile: null,
        },
        desktop_interaction: {
          checked: true,
          viewport: { width: 1440, height: 900 },
          overflow_x_px: 0,
          overflow_ok: true,
          interactive_detected: true,
          interaction_kind: 'sample_click',
          before_state: 'idle',
          after_state: 'loaded',
          state_changed: true,
          screenshot_before_path: beforePng,
          screenshot_after_path: afterPng,
          passed: true,
        },
        mobile_interaction: {
          checked: true,
          viewport: { width: 390, height: 844 },
          overflow_x_px: 0,
          overflow_ok: true,
          interactive_detected: true,
          interaction_kind: 'sample_click',
          before_state: 'idle',
          after_state: 'loaded',
          state_changed: true,
          passed: true,
        },
        lead_verification: {
          checked: false,
          test_email: null,
          qa_isolated: true,
          qa_headers_sent: { 'X-AISaaS-QA': '1' },
          submitted_url: null,
          http_status: null,
          confirmation_visible: false,
          confirmation_text: null,
          passed: true,
          skipped: true,
        },
        failures: [],
      },
      hookVariants: ['Stop losing 4 hours every week to manual scope checks'],
      keyNumbers: ['3-second browser check', 'Zero login required'],
      disclaimer: 'Sample benchmark on demo dataset; verify on your own files.',
      ctaLine: 'Join My Tool Early Access Free',
    })

    const validation = validatePreheatHandoffPreShoot(handoff)
    expect(validation.ok).toBe(true)
    expect(validation.normalized?.cta).toBe('Join My Tool Early Access Free')
    expect(validation.normalized?.smoke_id).toBe('smk-bridge-001')
    expect(validation.normalized?.before_image).toBe(beforePng)
    expect(validation.normalized?.after_image).toBe(afterPng)

    const planned = await executePromoteVideo({
      handoffData: handoff,
      outDir: join(workDir, 'out'),
      render: false,
      dryRun: true,
    })
    expect(planned.cta).toBe('Join My Tool Early Access Free')
    expect(planned.before_image).toBe(beforePng)
    expect(planned.after_image).toBe(afterPng)
    expect(planned.capture_target_url).toContain('utm_source=qa')
  })
})
