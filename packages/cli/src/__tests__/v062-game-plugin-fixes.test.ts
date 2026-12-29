import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import {
  buildComplianceContextFromDisk,
  buildGame,
  executeGameCommand,
  isValidA4ApprovalToken,
  packGameForChannel,
  publishGame,
  type GameComplianceContext,
} from '../services/game/index.js'

const MB = 1024 * 1024

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
})

function makeCompliantWxContext(overrides: Partial<GameComplianceContext> = {}): GameComplianceContext {
  return {
    slug: 'alchemy-breaker',
    entityType: 'enterprise',
    monetization: 'iaa',
    hasIsbnLicense: false,
    hasSoftwareCopyright: true,
    hasIcpFiling: true,
    ageRating: '8+',
    hasPrivacyPopup: true,
    hasAntiAddiction: true,
    mainPackageBytes: 2_000_000,
    hasIncentivizedShare: false,
    ...overrides,
  }
}

describe('v0.6.2 plugin-game regressions: subpackages budget split', () => {
  it('passes wx build & pack when game.json declares subpackages/subPackages (3MB main + 5MB subpackage = 8MB < 30MB) and reports mainBytes/subpackageBytes/totalBytes', () => {
    const mainPayloadBytes = 3 * MB
    const subPayloadBytes = 5 * MB

    // 1. buildGame with lowercase "subpackages" inside standard portal layout (games/<slug>/)
    const portalDir = makeTempDir('game-subpkg-build-')
    const projectDir = join(portalDir, 'games', 'subpkg-quest')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'game.js'), "console.log('boot');\n", 'utf8')
    writeFileSync(
      join(projectDir, 'game.json'),
      JSON.stringify({
        deviceOrientation: 'portrait',
        subpackages: [{ name: 'levels', root: 'subpackages/levels' }],
      }),
      'utf8',
    )
    writeFileSync(join(projectDir, 'main.bin'), new Uint8Array(mainPayloadBytes))
    mkdirSync(join(projectDir, 'subpackages', 'levels'), { recursive: true })
    writeFileSync(
      join(projectDir, 'subpackages', 'levels', 'stage1.bin'),
      new Uint8Array(subPayloadBytes),
    )

    const buildRes = buildGame({
      slug: 'subpkg-quest',
      engine: 'html5',
      target: 'wx',
      projectDir,
    })

    expect(buildRes.ok).toBe(true)
    expect(buildRes.exitCode).toBe(EXIT_CODES.OK)
    expect(buildRes.budget?.pass).toBe(true)
    expect(buildRes.totalBudget?.pass).toBe(true)
    expect(buildRes.mainBytes).toBeGreaterThan(mainPayloadBytes)
    expect(buildRes.mainBytes).toBeLessThan(4 * MB)
    expect(buildRes.subpackageBytes).toBe(subPayloadBytes)
    expect(buildRes.totalBytes).toBe(buildRes.mainBytes + buildRes.subpackageBytes)
    expect(buildRes.totalBytes).toBeGreaterThan(8 * MB)
    expect(buildRes.totalBytes).toBeLessThan(30 * MB)

    // buildComplianceContextFromDisk also excludes declared subpackages from mainPackageBytes
    const complianceCtx = buildComplianceContextFromDisk(portalDir, 'subpkg-quest', 'wx')
    expect(complianceCtx.mainPackageBytes).toBe(buildRes.mainBytes)
    expect(complianceCtx.mainPackageBytes).toBeLessThan(4 * MB)

    // 2. packGameForChannel + executeGameCommand('game.pack') with camelCase "subPackages"
    const packFiles: Record<string, string | Uint8Array> = {
      'game.js': "console.log('boot');\n",
      'game.json': JSON.stringify({
        deviceOrientation: 'portrait',
        subPackages: [{ name: 'stage2', root: './pkgs/stage2/' }],
      }),
      'main.bin': new Uint8Array(mainPayloadBytes),
      'pkgs/stage2/assets.bin': new Uint8Array(subPayloadBytes),
    }

    const packRes = packGameForChannel({
      slug: 'subpkg-quest',
      channel: 'wx',
      dryRun: true,
      files: packFiles,
    })

    expect(packRes.ok).toBe(true)
    expect(packRes.exitCode).toBe(EXIT_CODES.OK)
    expect(packRes.mainBytes).toBeGreaterThan(mainPayloadBytes)
    expect(packRes.mainBytes).toBeLessThan(4 * MB)
    expect(packRes.subpackageBytes).toBe(subPayloadBytes)
    expect(packRes.totalBytes).toBe(packRes.mainBytes + packRes.subpackageBytes)
    expect(packRes.compliance.mainBytes).toBe(packRes.mainBytes)
    expect(packRes.compliance.subpackageBytes).toBe(packRes.subpackageBytes)
    expect(packRes.compliance.totalBytes).toBe(packRes.totalBytes)

    const packEnvelope = executeGameCommand('game.pack', {
      slug: 'subpkg-quest',
      channel: 'wx',
      dryRun: true,
      files: packFiles,
    })
    expect(packEnvelope.ok).toBe(true)
    const packData = packEnvelope.data as Record<string, unknown>
    expect(packData.mainBytes).toBe(packRes.mainBytes)
    expect(packData.subpackageBytes).toBe(packRes.subpackageBytes)
    expect(packData.totalBytes).toBe(packRes.totalBytes)
  })

  it('blocks wx build & pack when main package exceeds 4MB (4.5MB main + 1MB subpackage) even if total < 30MB', () => {
    const mainPayloadBytes = Math.round(4.5 * MB)
    const subPayloadBytes = 1 * MB

    const projectDir = makeTempDir('game-over-main-')
    writeFileSync(join(projectDir, 'game.js'), "console.log('boot');\n", 'utf8')
    writeFileSync(
      join(projectDir, 'game.json'),
      JSON.stringify({
        subpackages: [{ name: 'dlc', root: 'subpackages/dlc' }],
      }),
      'utf8',
    )
    writeFileSync(join(projectDir, 'main.bin'), new Uint8Array(mainPayloadBytes))
    mkdirSync(join(projectDir, 'subpackages', 'dlc'), { recursive: true })
    writeFileSync(join(projectDir, 'subpackages', 'dlc', 'pack.bin'), new Uint8Array(subPayloadBytes))

    const buildRes = buildGame({
      slug: 'heavy-main',
      engine: 'html5',
      target: 'wx',
      projectDir,
    })
    expect(buildRes.ok).toBe(false)
    expect(buildRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(buildRes.budget?.pass).toBe(false)
    expect(buildRes.totalBudget?.pass).toBe(true)
    expect(buildRes.mainBytes).toBeGreaterThan(4 * MB)
    expect(buildRes.subpackageBytes).toBe(subPayloadBytes)
    expect(buildRes.totalBytes).toBe(buildRes.mainBytes + buildRes.subpackageBytes)
    expect(buildRes.error).toContain('main package size')

    const packRes = packGameForChannel({
      slug: 'heavy-main',
      channel: 'wx',
      dryRun: true,
      files: {
        'game.js': "console.log('boot');\n",
        'game.json': JSON.stringify({
          subPackages: [{ name: 'dlc', root: 'subpackages/dlc' }],
        }),
        'main.bin': new Uint8Array(mainPayloadBytes),
        'subpackages/dlc/pack.bin': new Uint8Array(subPayloadBytes),
      },
    })
    expect(packRes.ok).toBe(false)
    expect(packRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(packRes.mainBytes).toBeGreaterThan(4 * MB)
    expect(packRes.subpackageBytes).toBe(subPayloadBytes)
    expect(packRes.totalBytes).toBe(packRes.mainBytes + packRes.subpackageBytes)
    const mainViolation = packRes.compliance.violations.find(
      (v) => v.code === 'MINIGAME_BUDGET_EXCEEDED' && v.details?.scope === 'main',
    )
    expect(mainViolation).toBeDefined()
  })

  it('blocks wx build & pack when main <= 4MB but total package exceeds 30MB (2MB main + 29MB subpackage)', () => {
    const mainPayloadBytes = 2 * MB
    const subPayloadBytes = 29 * MB

    const projectDir = makeTempDir('game-over-total-')
    writeFileSync(join(projectDir, 'game.js'), "console.log('boot');\n", 'utf8')
    writeFileSync(
      join(projectDir, 'game.json'),
      JSON.stringify({
        subpackages: [{ name: 'huge', root: 'subpackages/huge' }],
      }),
      'utf8',
    )
    writeFileSync(join(projectDir, 'main.bin'), new Uint8Array(mainPayloadBytes))
    mkdirSync(join(projectDir, 'subpackages', 'huge'), { recursive: true })
    writeFileSync(
      join(projectDir, 'subpackages', 'huge', 'video.bin'),
      new Uint8Array(subPayloadBytes),
    )

    const buildRes = buildGame({
      slug: 'huge-total',
      engine: 'html5',
      target: 'wx',
      projectDir,
    })
    expect(buildRes.ok).toBe(false)
    expect(buildRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(buildRes.budget?.pass).toBe(true)
    expect(buildRes.totalBudget?.pass).toBe(false)
    expect(buildRes.mainBytes).toBeLessThan(4 * MB)
    expect(buildRes.subpackageBytes).toBe(subPayloadBytes)
    expect(buildRes.totalBytes).toBe(buildRes.mainBytes + buildRes.subpackageBytes)
    expect(buildRes.totalBytes).toBeGreaterThan(30 * MB)
    expect(buildRes.error).toContain('total package size')

    const packRes = packGameForChannel({
      slug: 'huge-total',
      channel: 'wx',
      dryRun: true,
      files: {
        'game.js': "console.log('boot');\n",
        'game.json': JSON.stringify({
          subPackages: [{ name: 'huge', root: 'subpackages/huge' }],
        }),
        'main.bin': new Uint8Array(mainPayloadBytes),
        'subpackages/huge/video.bin': new Uint8Array(subPayloadBytes),
      },
    })
    expect(packRes.ok).toBe(false)
    expect(packRes.exitCode).toBe(EXIT_CODES.GATE_FAILED)
    expect(packRes.mainBytes).toBeLessThan(4 * MB)
    expect(packRes.subpackageBytes).toBe(subPayloadBytes)
    expect(packRes.totalBytes).toBeGreaterThan(30 * MB)
    const totalViolation = packRes.compliance.violations.find(
      (v) => v.code === 'MINIGAME_BUDGET_EXCEEDED' && v.details?.scope === 'total',
    )
    expect(totalViolation).toBeDefined()
    expect(totalViolation?.details?.mainBytes).toBe(packRes.mainBytes)
    expect(totalViolation?.details?.subpackageBytes).toBe(packRes.subpackageBytes)
    expect(totalViolation?.details?.totalBytes).toBe(packRes.totalBytes)
  })
})

describe('v0.6.2 plugin-game regressions: honest preview_upload guidance & uploaderConfigured', () => {
  it('returns uploaderConfigured: false and explicit CLI upload guidance on non-dry-run preview_upload without previewUploader', () => {
    const ctx = makeCompliantWxContext()

    const wxRes = publishGame({
      slug: 'alchemy-breaker',
      channel: 'wx',
      mode: 'preview_upload',
      dryRun: false,
      complianceContext: ctx,
    })

    expect(wxRes.ok).toBe(true)
    expect(wxRes.dryRun).toBe(false)
    expect(wxRes.uploaded).toBe(false)
    expect(wxRes.uploaderConfigured).toBe(false)
    expect(wxRes.publishStage).toBe('bundle_preflight')
    expect(wxRes.manualUploadCommand).toContain('miniprogram-ci upload')
    expect(wxRes.manualUploadCommand).toContain('alchemy-breaker')
    expect(wxRes.uploadGuidance).toBeTruthy()
    expect(wxRes.uploadGuidance).toContain('uploaderConfigured=false')
    expect(wxRes.uploadGuidance).toContain(wxRes.manualUploadCommand!)

    // CLI envelope surfaces uploadGuidance in notices as well as data
    const env = executeGameCommand('game.publish', {
      slug: 'alchemy-breaker',
      channel: 'wx',
      mode: 'preview_upload',
      dryRun: false,
      complianceContext: ctx,
    })
    expect(env.ok).toBe(true)
    const envData = env.data as Record<string, unknown>
    expect(envData.uploaderConfigured).toBe(false)
    expect(envData.uploaded).toBe(false)
    expect(envData.manualUploadCommand).toContain('miniprogram-ci upload')
    expect(env.notices).toContain(wxRes.uploadGuidance)

    // Channel-specific CLI commands for tt / xhs
    const ttRes = publishGame({
      slug: 'alchemy-breaker',
      channel: 'tt',
      mode: 'preview_upload',
      dryRun: false,
      complianceContext: ctx,
    })
    expect(ttRes.uploaderConfigured).toBe(false)
    expect(ttRes.manualUploadCommand).toContain('bytedance-minigame-cli upload')

    // Contrast: when previewUploader IS configured, uploaderConfigured is true and guidance is null
    const uploadedRes = publishGame({
      slug: 'alchemy-breaker',
      channel: 'wx',
      mode: 'preview_upload',
      dryRun: false,
      complianceContext: ctx,
      previewUploader: ({ slug }) => ({
        uploaded: true,
        previewVersion: `preview-${slug}-1.0.0`,
      }),
    })
    expect(uploadedRes.ok).toBe(true)
    expect(uploadedRes.uploaderConfigured).toBe(true)
    expect(uploadedRes.uploaded).toBe(true)
    expect(uploadedRes.manualUploadCommand).toBeNull()
    expect(uploadedRes.uploadGuidance).toBeNull()
  })
})

describe('v0.6.2 plugin-game regressions: A4 approvalToken entropy & placeholder hardening', () => {
  const ctx = makeCompliantWxContext()

  const rejectedTokens = [
    'aaaaaaaa',
    'aaaaaaaaaaaaaaaa',
    'placeholder',
    'placeholder-token-2026',
    'test-approval-20261227',
    'dummy-approval-987654',
    'abcdabcdabcdabcd',
    '1234567890123456',
    'short-123',
    'token with spaces 1234',
  ]

  const acceptedTokens = [
    'hmac-sha256:9f86d081884c7d659a2feaa0c55ad015',
    'ed25519:a9b8c7d6e5f40312a9b8c7d6e5f40312',
    'a4-human-approved-20261227',
    'k9M2pQ7xR4vN8wL5zT3bC6fJ',
    'eyJhbGciOiJIUzI1NiJ9.eyJhcHByb3ZlZCI6dHJ1ZX0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ]

  it('rejects low-entropy, repeated, and placeholder A4 approval tokens in official_submit', () => {
    for (const badToken of rejectedTokens) {
      expect(isValidA4ApprovalToken(badToken), `expected "${badToken}" to be rejected`).toBe(false)

      const res = publishGame({
        slug: 'alchemy-breaker',
        channel: 'wx',
        mode: 'official_submit',
        complianceContext: ctx,
        humanApproval: {
          approvedBy: 'release-mgr@example.com',
          approvalToken: badToken,
          approvedAt: '2026-12-27T12:00:00Z',
        },
      })
      expect(res.ok, `expected official_submit to reject "${badToken}"`).toBe(false)
      expect(res.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
      expect(res.a4GateTriggered).toBe(true)
      expect(res.error?.code).toBe('A4_HUMAN_APPROVAL_REQUIRED')
    }
  })

  it('accepts signed, structured, and high-entropy compliant A4 approval tokens in official_submit', () => {
    for (const goodToken of acceptedTokens) {
      expect(isValidA4ApprovalToken(goodToken), `expected "${goodToken}" to be accepted`).toBe(true)

      const res = publishGame({
        slug: 'alchemy-breaker',
        channel: 'wx',
        mode: 'official_submit',
        complianceContext: ctx,
        humanApproval: {
          approvedBy: 'release-mgr@example.com',
          approvalToken: goodToken,
          approvedAt: '2026-12-27T12:00:00Z',
        },
      })
      expect(res.ok, `expected official_submit to accept "${goodToken}"`).toBe(true)
      expect(res.a4GateTriggered).toBe(false)
      expect(res.error).toBeNull()
    }
  })
})
