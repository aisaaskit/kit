import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  execute,
  fetchRemoteAdTelemetry,
  loadBuiltinPolicyPack,
  resolveConfiguredPreviewUploader,
} from '../services/game/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('game P1: remote ad telemetry in game ads audit', () => {
  it('fetches slot funnel and geo/ASN RPM from Control Plane and surfaces AD_FILL_LOSS_HIGH & LOW_RPM_GEO_ASN_ANOMALY', async () => {
    const mockFetcher = async (_method: string, path: string): Promise<Record<string, unknown>> => {
      if (path.includes('/revenue')) {
        return {
          ads: {
            adsense_usd: 1.2,
            adsense_impressions: 500,
            adsense_rpm: 2.4,
            adsterra_usd: 0.3,
            adsterra_cpm: 0.6,
          },
          geo_asn_telemetry: [
            { country: 'US', asn: 12345, asOrg: 'Unified School District', impressions: 250, revenueUsd: 0.05 },
            { country: 'GB', asn: 2856, asOrg: 'BT Public Internet', impressions: 250, revenueUsd: 0.75 },
          ],
        }
      }
      if (path.includes('by=event')) {
        return {
          rows: [
            { event_name: 'ad_slot_rendered', event_count: 100 },
            { event_name: 'ad_slot_loaded', event_count: 55 },
            { event_name: 'ad_slot_filled', event_count: 40 },
          ],
        }
      }
      if (path.includes('by=country')) {
        return {
          rows: [
            { country: 'US', visitors: 80, events: 400 },
            { country: 'GB', visitors: 20, events: 100 },
          ],
        }
      }
      return {}
    }

    const telemetry = await fetchRemoteAdTelemetry({
      projectId: 'chaos',
      env: 'production',
      days: 7,
      fetcher: mockFetcher,
    })

    expect(telemetry.source).toBe('remote_dashboard')
    expect(telemetry.slotTelemetry).toEqual({ rendered: 100, loaded: 55, filled: 40 })
    expect(telemetry.geoAsnTelemetry).toHaveLength(2)
    expect(telemetry.ads?.adsense_rpm).toBe(2.4)
    expect(telemetry.topCountries).toHaveLength(2)

    const dir = makeTempDir('game-p1-ads-remote-')
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(join(dir, 'public', 'ads.txt'), 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n')

    const auditRes = await execute('game.ads.audit', {
      cwd: dir,
      flags: {
        project: 'chaos',
        env: 'production',
        'ad-provider': 'adsense',
        remoteFetcher: mockFetcher,
      },
    })

    expect(auditRes.ok).toBe(true) // warnings do not fail ok
    const data = auditRes.data as {
      findings: Array<{ code: string; severity: string }>
      metrics: { renderToLoadRate: number; renderToFillRate: number; overallLossRatio: number; effectiveRpmBySegment: unknown[] }
      remoteTelemetry: { source: string; ads: { adsense_rpm: number } }
    }
    const codes = data.findings.map((f) => f.code)
    expect(codes).toContain('AD_FILL_LOSS_HIGH')
    expect(codes).toContain('LOW_RPM_GEO_ASN_ANOMALY')
    expect(data.metrics.renderToLoadRate).toBe(0.55)
    expect(data.metrics.renderToFillRate).toBe(0.4)
    expect(data.metrics.overallLossRatio).toBe(0.6)
    expect(data.metrics.effectiveRpmBySegment).toHaveLength(2)
    expect(data.remoteTelemetry.source).toBe('remote_dashboard')
    expect(data.remoteTelemetry.ads.adsense_rpm).toBe(2.4)
  })

  it('degrades gracefully when Control Plane telemetry request fails', async () => {
    const failingFetcher = async () => {
      throw new Error('Control Plane 503')
    }
    const telemetry = await fetchRemoteAdTelemetry({
      projectId: 'chaos',
      env: 'production',
      fetcher: failingFetcher,
    })
    expect(telemetry.source).toBe('unavailable')
    expect(telemetry.warning).toContain('503')
    expect(telemetry.slotTelemetry).toBeUndefined()
  })
})

describe('game P1: previewUploader adapters for wx / tt / xhs / itch', () => {
  it('returns undefined when uploader credentials or binaries are not configured', () => {
    const dir = makeTempDir('game-p1-uploader-none-')
    const uploader = resolveConfiguredPreviewUploader({
      projectDir: dir,
      slug: 'water-sort',
      channel: 'wx',
      env: {},
      whichBinary: () => null,
    })
    expect(uploader).toBeUndefined()
  })

  it('executes miniprogram-ci upload when wx build, private key, appid, and binary are configured', () => {
    const dir = makeTempDir('game-p1-uploader-wx-')
    const buildDir = join(dir, 'games', 'water-sort', 'build', 'wx')
    mkdirSync(buildDir, { recursive: true })
    writeFileSync(join(buildDir, 'game.js'), 'console.log(1)\n')
    const keyPath = join(dir, 'wx.key')
    writeFileSync(keyPath, 'PRIVATE-KEY')

    const calls: Array<{ bin: string; args: string[] }> = []
    const uploader = resolveConfiguredPreviewUploader({
      projectDir: dir,
      slug: 'water-sort',
      channel: 'wx',
      version: '1.2.3',
      env: {
        WX_MINIGAME_APPID: 'wx_real_appid_123',
        WX_MINIGAME_PRIVATE_KEY_PATH: keyPath,
      },
      whichBinary: (name) => (name === 'miniprogram-ci' ? '/usr/local/bin/miniprogram-ci' : null),
      execRunner: (bin, args) => {
        calls.push({ bin, args })
        return { status: 0, stdout: 'uploaded ok', stderr: '' }
      },
    })

    expect(uploader).toBeDefined()
    const res = uploader!({ slug: 'water-sort', channel: 'wx', tool: 'miniprogram-ci' })
    expect(res.uploaded).toBe(true)
    expect(res.previewVersion).toBe('1.2.3')
    expect(calls).toHaveLength(1)
    expect(calls[0].bin).toBe('/usr/local/bin/miniprogram-ci')
    expect(calls[0].args).toEqual(
      expect.arrayContaining(['upload', '--pp', buildDir, '--pkp', keyPath, '--appid', 'wx_real_appid_123', '--uv', '1.2.3']),
    )
  })

  it('executes butler push for itch via .aisaas/game-upload.json and never bypasses A4 on official_submit', async () => {
    const dir = makeTempDir('game-p1-uploader-itch-')
    await execute('game.add', { cwd: dir, positionals: ['water-sort'], flags: { engine: 'html5' } })
    await execute('game.build', { cwd: dir, positionals: ['water-sort'], flags: { target: 'web' } })
    writeFileSync(
      join(dir, 'games', 'water-sort', 'main.js'),
      "let paused=false,audioMuted=false; window.addEventListener('blur',()=>{paused=true;audioMuted=true;});\n",
    )
    mkdirSync(join(dir, '.aisaas'), { recursive: true })
    writeFileSync(
      join(dir, '.aisaas', 'game-upload.json'),
      JSON.stringify({ itch: { user: 'my-studio', channel: 'html5' } }),
    )

    const calls: Array<{ bin: string; args: string[] }> = []
    const uploader = resolveConfiguredPreviewUploader({
      projectDir: dir,
      slug: 'water-sort',
      channel: 'itch',
      env: {},
      whichBinary: (name) => (name === 'butler' ? '/usr/local/bin/butler' : null),
      execRunner: (bin, args) => {
        calls.push({ bin, args })
        return { status: 0, stdout: 'pushed', stderr: '' }
      },
    })
    expect(uploader).toBeDefined()

    // preview_upload runs the uploader
    const previewRes = await execute('game.publish', {
      cwd: dir,
      positionals: ['water-sort'],
      flags: { channel: 'itch', env: 'sandbox', mode: 'preview_upload', previewUploader: uploader },
    })
    expect(previewRes.ok).toBe(true)
    const previewData = previewRes.data as { uploaded: boolean; uploaderConfigured: boolean; publishStage: string }
    expect(previewData.uploaderConfigured).toBe(true)
    expect(previewData.uploaded).toBe(true)
    expect(previewData.publishStage).toBe('uploaded')
    expect(calls).toHaveLength(1)
    expect(calls[0].args[0]).toBe('push')
    expect(calls[0].args[2]).toBe('my-studio/water-sort:html5')

    // official_submit STILL blocks behind A4 without calling uploader again
    const officialRes = await execute('game.publish', {
      cwd: dir,
      positionals: ['water-sort'],
      flags: { channel: 'itch', env: 'production', mode: 'official_submit', previewUploader: uploader },
    })
    expect(officialRes.ok).toBe(false)
    expect(officialRes.error?.code).toBe('A4_HUMAN_APPROVAL_REQUIRED')
    expect(calls).toHaveLength(1)
  })
})

describe('game P1: game policy sync local snapshot persistence & diff', () => {
  it('persists policy snapshot to .aisaas/policies/<channel>.json and diffs against previous snapshot', async () => {
    const dir = makeTempDir('game-p1-policy-sync-')
    await execute('game.add', { cwd: dir, positionals: ['alchemy-cocos'], flags: { engine: 'cocos' } })

    // dry-run does NOT write snapshot
    const dryRes = await execute('game.policy.sync', {
      cwd: dir,
      flags: { channel: 'wx', 'dry-run': true },
    })
    expect(dryRes.ok).toBe(true)
    const snapPath = join(dir, '.aisaas', 'policies', 'wx.json')
    expect(existsSync(snapPath)).toBe(false)

    // Seed an older snapshot (v0.9.0 missing last rule)
    const latest = loadBuiltinPolicyPack('wx')
    const older = {
      ...latest,
      version: '0.9.0',
      rules: latest.rules.slice(0, -1),
    }
    mkdirSync(join(dir, '.aisaas', 'policies'), { recursive: true })
    writeFileSync(snapPath, JSON.stringify(older, null, 2), 'utf8')

    // Real sync diffs against v0.9.0, reports affected games, and updates snapshot to 1.0.0
    const syncRes = await execute('game.policy.sync', {
      cwd: dir,
      flags: { channel: 'wx' },
    })
    expect(syncRes.ok).toBe(true)
    const data = syncRes.data as {
      snapshotWritten: boolean
      snapshotPath: string
      diff: { versionChanged: boolean; fromVersion: string; toVersion: string; addedRules: unknown[]; affectedGameSlugs: string[] }
    }
    expect(data.snapshotWritten).toBe(true)
    expect(data.snapshotPath).toBe(snapPath)
    expect(data.diff.versionChanged).toBe(true)
    expect(data.diff.fromVersion).toBe('0.9.0')
    expect(data.diff.toVersion).toBe(latest.version)
    expect(data.diff.addedRules).toHaveLength(1)
    expect(data.diff.affectedGameSlugs).toContain('alchemy-cocos')

    const persisted = JSON.parse(readFileSync(snapPath, 'utf8'))
    expect(persisted.version).toBe(latest.version)
  })
})
