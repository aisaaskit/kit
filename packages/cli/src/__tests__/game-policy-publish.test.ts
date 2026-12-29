import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DurableMemorySchema, EXIT_CODES } from '@aisaaskit/contracts'
import {
  BUILTIN_POLICY_CHANNELS,
  checkPolicyCompliance,
  diffPolicyPack,
  loadAllBuiltinPolicyPacks,
  loadBuiltinPolicyPack,
  publishGame,
  recordRejectionFeedback,
  type GameComplianceContext,
} from '../services/game/index.js'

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
    mainPackageBytes: 2_100_000,
    hasIncentivizedShare: false,
    ...overrides,
  }
}

describe('Versioned channel compliance policy knowledge base & rejection feedback loop', () => {
  it('loads and validates all 11 built-in policy packs including overseas crazygames, gd, y8, and kongregate', () => {
    const all = loadAllBuiltinPolicyPacks()
    expect(Object.keys(all).sort()).toEqual([...BUILTIN_POLICY_CHANNELS].sort())
    for (const overseas of ['crazygames', 'gd', 'y8', 'kongregate', 'poki', 'playgama', 'itch'] as const) {
      expect(all[overseas]).toBeDefined()
      expect(all[overseas].channel).toBe(overseas)
    }
    expect(all.wx.package_limits.max_main_bytes).toBe(4 * 1024 * 1024)
    expect(all.tt.package_limits.max_main_bytes).toBe(4 * 1024 * 1024)
    expect(all.xhs.package_limits.max_main_bytes).toBe(4 * 1024 * 1024)
    expect(all.wx.qualifications.iaa_requires_isbn_license).toBe(false)
    expect(all.wx.qualifications.iap_requires_isbn_license).toBe(true)
  })

  it('enforces IAA vs IAP ISBN/版号 boundary, 4MB limit, privacy popup, and age ratings on wx', () => {
    const wxPack = loadBuiltinPolicyPack('wx')

    // Pure IAA passes without ISBN/版号
    const iaaReport = checkPolicyCompliance(makeCompliantWxContext({ monetization: 'iaa', hasIsbnLicense: false }), wxPack)
    expect(iaaReport.ok).toBe(true)

    // IAP without ISBN/版号 fails and flags A4 blocker
    const iapFail = checkPolicyCompliance(
      makeCompliantWxContext({ monetization: 'iap', hasIsbnLicense: false }),
      wxPack,
    )
    expect(iapFail.ok).toBe(false)
    expect(iapFail.failedRules.map((r) => r.ruleId)).toContain('wx.iap_isbn_boundary')
    expect(iapFail.a4Blockers).toContain('wx.iap_isbn_boundary')
  })

  it('enforces overseas AI redlines, first-submission throttle, social isolation & AdSense preflight', () => {
    const playgamaPack = loadBuiltinPolicyPack('playgama')
    const badPortal = checkPolicyCompliance(
      {
        slug: 'bulk-game',
        usesDirectLocalStorage: true,
        hasBlurPauseAndResume: false,
        firstSubmissionBatchSize: 5,
        socialAccountIsolated: false,
        usesAiAssets: true,
        aiDisclosed: false,
      },
      playgamaPack,
    )
    expect(badPortal.ok).toBe(false)
    const failedPortalIds = badPortal.failedRules.map((r) => r.ruleId)
    expect(failedPortalIds).toContain('playgama.forbid_direct_localstorage')
    expect(failedPortalIds).toContain('playgama.first_submission_throttle')
    expect(failedPortalIds).toContain('playgama.social_account_isolation')
    expect(failedPortalIds).toContain('playgama.ai_content_disclosure')

    const adsensePack = loadBuiltinPolicyPack('adsense')
    const badAdsense = checkPolicyCompliance(
      {
        slug: 'portal-home',
        thinPageRatio: 0.65,
        hasTrustPages: false,
        hasPlaceholderCopy: true,
        hasAdsTxt: false,
        hasKidsPageAds: true,
      },
      adsensePack,
    )
    expect(badAdsense.ok).toBe(false)
    expect(badAdsense.failedRules).toHaveLength(5)
  })

  it('runs rejection-feedback loop: rejection -> new automated policy check rule + memory entry + policy diff', () => {
    const wxPack = loadBuiltinPolicyPack('wx')
    const feedbackResult = recordRejectionFeedback(
      wxPack,
      {
        channel: 'wx',
        project_id: 'alchemy-arcade',
        ticket_id: 'TK-402',
        rejection_reason: 'Splash screen missing mandatory health gaming notice (健康游戏忠告)',
        proposed_rule_id: 'wx.feedback.health_gaming_notice',
        evidence_refs: ['r2://reviews/wx/tk-402-screenshot.png'],
      },
      {
        forbiddenPattern: 'MISSING_HEALTH_NOTICE',
        nowIso: '2026-12-19T14:00:00Z',
      },
    )

    // Validates DurableMemory schema & bumped policy version
    const parsedMemory = DurableMemorySchema.parse(feedbackResult.memoryEntry)
    expect(parsedMemory.ticket_id).toBe('TK-402')
    expect(feedbackResult.updatedPolicyPack.version).toBe('1.0.1')
    expect(feedbackResult.diff.addedRules.map((r) => r.id)).toContain('wx.feedback.health_gaming_notice')
    expect(feedbackResult.diff.hasBreakingChanges).toBe(true)

    // diffPolicyPack also identifies affected games
    const diffWithGames = diffPolicyPack(wxPack, feedbackResult.updatedPolicyPack, [
      { slug: 'alchemy-breaker', channels: ['wx', 'tt'] },
      { slug: 'itch-only', channels: ['itch'] },
    ])
    expect(diffWithGames.affectedGameSlugs).toEqual(['alchemy-breaker'])

    // New automated preflight rule blocks games failing the learned rule
    const blockedCheck = checkPolicyCompliance(
      makeCompliantWxContext({ sourceCorpus: 'boot_screen: MISSING_HEALTH_NOTICE' }),
      feedbackResult.updatedPolicyPack,
    )
    expect(blockedCheck.ok).toBe(false)
    expect(blockedCheck.failedRules.map((r) => r.ruleId)).toContain('wx.feedback.health_gaming_notice')

    // Passes once fixed!
    const fixedCheck = checkPolicyCompliance(
      makeCompliantWxContext({
        sourceCorpus: '抵制不良游戏，拒绝盗版游戏。注意自我保护，谨防受骗上当。',
        customFlags: { [feedbackResult.newRule.check_key]: true },
      }),
      feedbackResult.updatedPolicyPack,
    )
    expect(fixedCheck.ok).toBe(true)

    // Invalid regex in forbidden_pattern fails safely instead of throwing uncaught SyntaxError
    const badRegexPack = {
      ...wxPack,
      rules: [
        ...wxPack.rules,
        {
          id: 'wx.feedback.bad_regex',
          category: 'custom_feedback' as const,
          severity: 'error' as const,
          title: 'Broken regex guard',
          description: 'Malformed regex pattern',
          check_key: 'feedback_bad_regex',
          expected: true,
          a4_human_only: false,
          forbidden_pattern: '[unclosed(',
        },
      ],
    }
    const badRegexRes = checkPolicyCompliance(
      makeCompliantWxContext({ sourceCorpus: 'normal content' }),
      badRegexPack,
    )
    expect(badRegexRes.ok).toBe(false)
    expect(badRegexRes.failedRules.map((r) => r.ruleId)).toContain('wx.feedback.bad_regex')
  })
})

describe('game.publish A4 human approval gate', () => {
  it('automates preflight and preview_upload via miniprogram-ci while blocking official_submit behind A4', () => {
    const ctx = makeCompliantWxContext()

    // 1. Preview upload without vendor previewUploader returns honest bundle_preflight (uploaded: false), and uploaded: true when previewUploader succeeds
    const previewRes = publishGame({
      slug: 'alchemy-breaker',
      channel: 'wx',
      mode: 'preview_upload',
      complianceContext: ctx,
    })
    expect(previewRes.ok).toBe(true)
    expect(previewRes.status).toBe('completed')
    expect(previewRes.uploaded).toBe(false)
    expect(previewRes.publishStage).toBe('bundle_preflight')
    expect(previewRes.deliveryStatus).toBe('bundle_preflight')
    expect(previewRes.a4GateTriggered).toBe(false)
    expect(previewRes.previewTool).toBe('miniprogram-ci')

    const portalPreflight = publishGame({
      slug: 'alchemy-breaker',
      channel: 'crazygames',
      mode: 'preview_upload',
      complianceContext: { ...ctx, hasBlurPauseAndResume: true },
    })
    expect(portalPreflight.ok).toBe(true)
    expect(portalPreflight.uploaded).toBe(false)
    expect(portalPreflight.publishStage).toBe('bundle_preflight')
    expect(portalPreflight.previewTool).toBe('bundle_preflight')
    expect(portalPreflight.previewVersion).toBeNull()

    const uploadedPreview = publishGame({
      slug: 'alchemy-breaker',
      channel: 'wx',
      mode: 'preview_upload',
      complianceContext: ctx,
      previewUploader: ({ slug, channel }) => ({
        uploaded: true,
        previewVersion: `ci-${slug}-${channel}-v1`,
      }),
    })
    expect(uploadedPreview.ok).toBe(true)
    expect(uploadedPreview.uploaded).toBe(true)
    expect(uploadedPreview.publishStage).toBe('uploaded')
    expect(uploadedPreview.previewVersion).toBe('ci-alchemy-breaker-wx-v1')

    // 2. Official submission WITHOUT humanApproval is strictly BLOCKED by A4 even with A3 + autoApprove
    const blockedOfficial = publishGame({
      slug: 'alchemy-breaker',
      channel: 'wx',
      mode: 'official_submit',
      autonomyLevel: 'A3',
      autoApprove: true,
      complianceContext: ctx,
    })
    expect(blockedOfficial.ok).toBe(false)
    expect(blockedOfficial.status).toBe('blocked')
    expect(blockedOfficial.exitCode).toBe(EXIT_CODES.AWAITING_AUTH)
    expect(blockedOfficial.a4GateTriggered).toBe(true)
    expect(blockedOfficial.requiredHumanAction).toBe('minigame_qualification_or_official_submit')
    expect(blockedOfficial.error?.code).toBe('A4_HUMAN_APPROVAL_REQUIRED')

    // 3. Qualification bypass is permanently FORBIDDEN
    const bypassAttempt = publishGame({
      slug: 'alchemy-breaker',
      channel: 'wx',
      mode: 'preview_upload',
      bypassQualification: true,
      complianceContext: ctx,
    })
    expect(bypassAttempt.ok).toBe(false)
    expect(bypassAttempt.exitCode).toBe(EXIT_CODES.FORBIDDEN)
    expect(bypassAttempt.a4GateTriggered).toBe(true)
    expect(bypassAttempt.error?.code).toBe('A4_QUALIFICATION_BYPASS_FORBIDDEN')

    // 4. Explicit signed human approval unlocks official_submit
    const approvedOfficial = publishGame({
      slug: 'alchemy-breaker',
      channel: 'wx',
      mode: 'official_submit',
      complianceContext: ctx,
      humanApproval: {
        approvedBy: 'maintainer@example.com',
        approvalToken: 'a4-approved-token-20261219',
        approvedAt: '2026-12-19T14:30:00Z',
      },
    })
    expect(approvedOfficial.ok).toBe(true)
    expect(approvedOfficial.status).toBe('completed')
    expect(approvedOfficial.a4GateTriggered).toBe(false)
  })

  it('verifies templates/game-portal thin /play/ noindex & solver-to-game template wiring', () => {
    const serverIndex = readFileSync(
      new URL('../../../../templates/game-portal/server/index.ts', import.meta.url),
      'utf8',
    )
    expect(serverIndex).toContain('buildPlayPageMeta')
    expect(serverIndex).toContain('/^\\/games\\/([^/]+)\\/play$/')
    expect(serverIndex).toContain('meta.robots')

    const playPage = readFileSync(
      new URL('../../../../templates/game-portal/web/src/pages/GamePlayPage.tsx', import.meta.url),
      'utf8',
    )
    expect(playPage).toContain('data-game-ready')
    expect(playPage).toContain('data-game-paused')
    expect(playPage).toContain('resume-btn')

    const solverPage = readFileSync(
      new URL('../../../../templates/game-portal/web/src/pages/SolverPage.tsx', import.meta.url),
      'utf8',
    )
    expect(solverPage).toContain('ResultSpacer')
    expect(solverPage).toContain('PostSolveNudge')
    expect(solverPage).toContain('FaqAccordion')
    expect(solverPage).toContain('AnswerCard')

    const postSolveNudge = readFileSync(
      new URL('../../../../templates/game-portal/web/src/components/PostSolveNudge.tsx', import.meta.url),
      'utf8',
    )
    expect(postSolveNudge).toContain('data-post-solve-nudge')
    expect(postSolveNudge).toContain('data-track="solver_to_game"')

    const portalLib = readFileSync(
      new URL('../../../../templates/game-portal/web/src/lib/portal.ts', import.meta.url),
      'utf8',
    )
    expect(portalLib).toContain("indexTier: 'thin_play'")
    expect(portalLib).toContain('noindex, follow')
    expect(portalLib).toContain('buildFaqPageJsonLd')
  })
})
