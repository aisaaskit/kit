import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { type CommandSpec } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { loadAppLinksState } from '../../../core/app-links.js'
import { resolveOptionalConsoleCredentials } from '../../../core/console-client.js'
import { okResult } from '../../../core/envelope.js'
import { getGitHeadSha } from '../../../core/git.js'
import { resolveAllWranglerConfigPaths } from '../../../core/project-paths.js'
import { CommandRegistry, type CommandContext } from '../../../core/registry.js'
import { parseJsonc, parseYaml } from '../../../core/yaml.js'
import { auditCreditsCronMaintenance } from '../credits-governance.js'
import { inspectDeployPlanReadiness, type DeployPlanReadiness } from '../deploy/index.js'
import type { VerificationScope } from '../qa-billing.js'

import type {
  GraduationConditionEvaluation,
  GraduationConditionId,
  GraduationGateStatus,
  ParsedReleaseRecord,
  ProductionReadbackEvaluation,
  SandboxGraduationEvaluation,
} from './types.js'
import {
  commitsMatch,
  evaluateCurrentReleaseSelection,
  inspectWalkthroughEvidence,
  isProductionCustomDomain,
  isRelevantFailureForProjectEnv,
  normalizeLifecycleEnv,
  parseIsoTimestampMs,
  parseVerificationScope,
  readBuildProofDigestForEnv,
  readEvidenceCandidates,
  readExplicitGateEntry,
  readLocalReleases,
  validateEvidenceForCurrentVersion,
  type NormalizedEvidenceRecord,
} from './evidence.js'

export function evaluateSandboxGraduationScorecard(params: {
  dir: string
  expectedProjectId: string | null
  currentCommitSha: string | null
  currentSandboxBuildDigest: string | null
  validSandboxRelease: ParsedReleaseRecord | null
  latestSandboxUrl: string | null
  walkthrough: ReturnType<typeof inspectWalkthroughEvidence>
  isCommercialApp: boolean
  isApiOnlyApp: boolean
  isPrivateInternalApp: boolean
  hasMcpServer: boolean
  usesCredits: boolean
  creditsCronOk: boolean
  creditsCronMissing: string[]
}): SandboxGraduationEvaluation {
  const {
    dir,
    expectedProjectId,
    currentCommitSha,
    currentSandboxBuildDigest,
    validSandboxRelease,
    latestSandboxUrl,
    walkthrough,
    isCommercialApp,
    isApiOnlyApp,
    isPrivateInternalApp,
    hasMcpServer,
    usesCredits,
    creditsCronOk,
    creditsCronMissing,
  } = params

  const currentReleaseId = validSandboxRelease?.release_id ?? null
  const effectiveCommitSha = currentCommitSha ?? validSandboxRelease?.commit_sha ?? null
  const effectiveBuildDigest = currentSandboxBuildDigest ?? validSandboxRelease?.build_digest ?? null
  const sandboxUrlHint = latestSandboxUrl || 'https://<sandbox-domain>'

  const rejectedEvidence: Array<{ source: string; reasons: string[] }> = [...walkthrough.rejected]
  const combinedRecords = readEvidenceCandidates(dir, [
    '.aisaas/state/graduation-evidence.json',
    '.aisaas/state/qa-evidence.json',
  ])
  const seoRecords = readEvidenceCandidates(dir, [
    '.aisaas/state/qa-seo-sandbox.json',
    '.aisaas/state/qa-seo.json',
  ])
  const stabilityRecords = readEvidenceCandidates(dir, [
    '.aisaas/state/deploy-verify-sandbox.json',
    '.aisaas/state/sandbox-deploy-verify.json',
    '.aisaas/state/deploy-verify.json',
  ])
  const billingRecords = readEvidenceCandidates(dir, [
    '.aisaas/state/qa-billing-sandbox.json',
    '.aisaas/state/qa-billing.json',
    '.aisaas/state/billing-verify.json',
  ])
  const mcpRecords = readEvidenceCandidates(dir, [
    '.aisaas/state/qa-mcp-sandbox.json',
    '.aisaas/state/qa-mcp.json',
  ])

  const allWalkthroughAndCombined = [...walkthrough.records, ...combinedRecords].sort(
    (a, b) => b.sort_ms - a.sort_ms,
  )

  const checkExplicitGatePassOrFail = (
    records: NormalizedEvidenceRecord[],
    gateId: GraduationConditionId,
    allowedScopes: readonly VerificationScope[],
    opts: { requireReleaseId: boolean; requiredEnv?: 'sandbox' },
  ): {
    status: 'passed' | 'failed' | 'missing'
    record: NormalizedEvidenceRecord | null
    reasons: string[]
    visualReviewStatus?: 'approved' | 'pending_human_review'
  } => {
    const reasonsSet = new Set<string>()
    let latestFail: NormalizedEvidenceRecord | null = null
    let latestPass: { rec: NormalizedEvidenceRecord; visualReview?: 'approved' | 'pending_human_review' } | null = null

    for (const rec of records) {
      const explicit = readExplicitGateEntry(rec, gateId)
      if (!explicit) continue
      if (rec.project_id && expectedProjectId && rec.project_id !== expectedProjectId) {
        rejectedEvidence.push({ source: `${rec.source}[${gateId}]`, reasons: ['project_id_mismatch'] })
        continue
      }
      if (explicit.passed === false || explicit.status === 'failed' || explicit.status === 'fail') {
        if (!latestFail || rec.sort_ms > latestFail.sort_ms) latestFail = rec
        continue
      }
      if (explicit.passed === true) {
        const errs = validateEvidenceForCurrentVersion(rec, {
          expectedProjectId,
          requiredEnv: opts.requiredEnv,
          allowedScopes,
          currentReleaseId,
          requireReleaseId: opts.requireReleaseId,
          currentCommitSha: effectiveCommitSha,
          currentBuildDigest: effectiveBuildDigest,
        })
        if (errs.length === 0) {
          if (!latestPass || rec.sort_ms > latestPass.rec.sort_ms) {
            latestPass = { rec, visualReview: explicit.visual_review_status }
          }
        } else {
          for (const e of errs) reasonsSet.add(e)
        }
      }
    }

    if (latestFail && (!latestPass || latestFail.sort_ms >= latestPass.rec.sort_ms)) {
      return { status: 'failed', record: latestFail, reasons: [`Latest ${gateId} check failed (${latestFail.source})`] }
    }
    if (latestPass) {
      return {
        status: 'passed',
        record: latestPass.rec,
        reasons: [],
        visualReviewStatus: latestPass.visualReview,
      }
    }
    return { status: 'missing', record: null, reasons: Array.from(reasonsSet) }
  }

  const conditions: GraduationConditionEvaluation[] = []

  // 1. Business Journey
  {
    const nextCmd = 'aisaaskit project qa walkthrough --env sandbox --browser --dir . --json'
    if (walkthrough.failed) {
      conditions.push({
        id: 'business_journey',
        label: '1. Business Journey (Sandbox E2E)',
        applicable: true,
        applicability_reason: 'Always required before production launch',
        status: 'failed',
        verification_scope: null,
        evidence_source: walkthrough.records[0]?.source ?? null,
        executed_at: walkthrough.records[0]?.executed_at ?? null,
        gaps: ['Latest sandbox walkthrough failed — newer failure overrides any older pass'],
        next_command: nextCmd,
      })
    } else if (walkthrough.latestValid) {
      conditions.push({
        id: 'business_journey',
        label: '1. Business Journey (Sandbox E2E)',
        applicable: true,
        applicability_reason: 'Always required before production launch',
        status: 'passed',
        verification_scope: walkthrough.latestValid.verification_scope,
        evidence_source: walkthrough.latestValid.source,
        executed_at: walkthrough.latestValid.executed_at,
        gaps: [],
        next_command: null,
      })
    } else {
      const explicit = checkExplicitGatePassOrFail(combinedRecords, 'business_journey', ['sandbox_deployed'], {
        requireReleaseId: true,
        requiredEnv: 'sandbox',
      })
      const gaps: string[] = []
      if (!validSandboxRelease) gaps.push('No valid current-version sandbox release recorded')
      if (walkthrough.rejected.length > 0) {
        gaps.push(`Rejected walkthrough evidence: ${walkthrough.rejected[0]!.reasons.join(', ')}`)
      } else if (explicit.status !== 'passed') {
        gaps.push('Missing current-version sandbox_deployed walkthrough evidence (required > 0, browser screenshots > 0)')
      }
      conditions.push({
        id: 'business_journey',
        label: '1. Business Journey (Sandbox E2E)',
        applicable: true,
        applicability_reason: 'Always required before production launch',
        status: explicit.status,
        verification_scope: explicit.record?.verification_scope ?? null,
        evidence_source: explicit.record?.source ?? null,
        executed_at: explicit.record?.executed_at ?? null,
        gaps: explicit.status === 'passed' ? [] : gaps,
        next_command: explicit.status === 'passed' ? null : nextCmd,
      })
    }
  }

  // 2. SEO / GEO & SSR
  {
    const nextCmd = `aisaaskit project qa seo --url ${sandboxUrlHint} --env sandbox --dir . --json`
    if (isApiOnlyApp) {
      conditions.push({
        id: 'seo_geo',
        label: '2. SEO / GEO & SSR First Paint',
        applicable: false,
        applicability_reason: 'Declared api_only / seo_applicable=false in .aisaas/profile.yaml',
        status: 'not_applicable',
        verification_scope: null,
        evidence_source: null,
        executed_at: null,
        gaps: [],
        next_command: null,
      })
    } else {
      const explicit = checkExplicitGatePassOrFail(allWalkthroughAndCombined, 'seo_geo', ['sandbox_deployed'], {
        requireReleaseId: true,
        requiredEnv: 'sandbox',
      })
      let latestSeoFail: NormalizedEvidenceRecord | null = null
      let latestSeoPass: NormalizedEvidenceRecord | null = null
      const seoRejectReasons: string[] = []

      for (const rec of seoRecords) {
        if (isRelevantFailureForProjectEnv(rec, expectedProjectId, 'sandbox', currentReleaseId, effectiveCommitSha)) {
          if (!latestSeoFail || rec.sort_ms > latestSeoFail.sort_ms) latestSeoFail = rec
        }
        const errs = validateEvidenceForCurrentVersion(rec, {
          expectedProjectId,
          requiredEnv: 'sandbox',
          allowedScopes: ['sandbox_deployed'],
          currentReleaseId,
          requireReleaseId: true,
          currentCommitSha: effectiveCommitSha,
          currentBuildDigest: effectiveBuildDigest,
        })
        if (errs.length === 0) {
          if (!latestSeoPass || rec.sort_ms > latestSeoPass.sort_ms) latestSeoPass = rec
        } else {
          rejectedEvidence.push({ source: rec.source, reasons: errs })
          seoRejectReasons.push(...errs)
        }
      }

      // A valid current sandbox_deployed walkthrough with passed live-smoke + seo-geo-static-guard also proves live SEO/SSR.
      let wtSeoPass: NormalizedEvidenceRecord | null = null
      if (walkthrough.latestValid) {
        const journeys = Array.isArray(walkthrough.latestValid.data.journeys)
          ? (walkthrough.latestValid.data.journeys as Array<Record<string, unknown>>)
          : []
        const hasLiveSmokePass = journeys.some((j) => j.id === 'live-smoke' && j.status === 'passed')
        const hasStaticSeoFail = journeys.some((j) => j.id === 'seo-geo-static-guard' && j.status === 'failed')
        const hasStaticSeoPass = journeys.some((j) => j.id === 'seo-geo-static-guard' && j.status === 'passed')
        if (hasLiveSmokePass && hasStaticSeoPass && !hasStaticSeoFail) {
          wtSeoPass = walkthrough.latestValid
        }
      }

      const bestPass = [latestSeoPass, explicit.record && explicit.status === 'passed' ? explicit.record : null, wtSeoPass]
        .filter((r): r is NormalizedEvidenceRecord => r !== null)
        .sort((a, b) => b.sort_ms - a.sort_ms)[0] ?? null
      const bestFail = [latestSeoFail, explicit.status === 'failed' ? explicit.record : null]
        .filter((r): r is NormalizedEvidenceRecord => r !== null)
        .sort((a, b) => b.sort_ms - a.sort_ms)[0] ?? null

      if (bestFail && (!bestPass || bestFail.sort_ms >= bestPass.sort_ms)) {
        conditions.push({
          id: 'seo_geo',
          label: '2. SEO / GEO & SSR First Paint',
          applicable: true,
          applicability_reason: 'Public web app requires live sandbox SSR & SEO/GEO verification',
          status: 'failed',
          verification_scope: bestFail.verification_scope,
          evidence_source: bestFail.source,
          executed_at: bestFail.executed_at,
          gaps: [`Latest sandbox SEO/GEO check failed (${bestFail.source})`],
          next_command: nextCmd,
        })
      } else if (bestPass) {
        conditions.push({
          id: 'seo_geo',
          label: '2. SEO / GEO & SSR First Paint',
          applicable: true,
          applicability_reason: 'Public web app requires live sandbox SSR & SEO/GEO verification',
          status: 'passed',
          verification_scope: bestPass.verification_scope,
          evidence_source: bestPass.source,
          executed_at: bestPass.executed_at,
          gaps: [],
          next_command: null,
        })
      } else {
        conditions.push({
          id: 'seo_geo',
          label: '2. SEO / GEO & SSR First Paint',
          applicable: true,
          applicability_reason: 'Public web app requires live sandbox SSR & SEO/GEO verification',
          status: 'missing',
          verification_scope: null,
          evidence_source: null,
          executed_at: null,
          gaps: [
            seoRejectReasons.length > 0
              ? `SEO evidence invalid for current sandbox release (${Array.from(new Set(seoRejectReasons)).slice(0, 3).join(', ')})`
              : 'Missing current-version sandbox_deployed SEO/GEO + live SSR verification',
          ],
          next_command: nextCmd,
        })
      }
    }
  }

  // 3. Responsive & UI Craft (automated checks do NOT replace manual human visual inspection)
  {
    const nextCmd = 'aisaaskit project qa walkthrough --env sandbox --browser --all-pages --dir . --json'
    if (isApiOnlyApp) {
      conditions.push({
        id: 'responsive_ui',
        label: '3. Responsive Layout & UI Craft',
        applicable: false,
        applicability_reason: 'Declared api_only in .aisaas/profile.yaml (no web UI)',
        status: 'not_applicable',
        verification_scope: null,
        evidence_source: null,
        executed_at: null,
        gaps: [],
        next_command: null,
      })
    } else {
      const explicit = checkExplicitGatePassOrFail(allWalkthroughAndCombined, 'responsive_ui', ['sandbox_deployed'], {
        requireReleaseId: true,
        requiredEnv: 'sandbox',
      })
      let wtResponsivePass: NormalizedEvidenceRecord | null = null
      let wtResponsiveFailReason: string | null = null
      let visualReviewStatus: 'approved' | 'pending_human_review' =
        explicit.visualReviewStatus ?? 'pending_human_review'

      if (walkthrough.latestValid) {
        const bEv =
          walkthrough.latestValid.data.browser_evidence &&
          typeof walkthrough.latestValid.data.browser_evidence === 'object'
            ? (walkthrough.latestValid.data.browser_evidence as Record<string, unknown>)
            : null
        const hasOverflow = Boolean(
          bEv &&
            (bEv.horizontal_overflow_desktop === true ||
              bEv.horizontal_overflow_mobile === true ||
              bEv.desktop_overflow === true ||
              bEv.mobile_overflow === true),
        )
        const clsBad = Boolean(bEv && typeof bEv.cls_score === 'number' && bEv.cls_score > 0.1)
        if (walkthrough.latestValid.data.human_visual_review === 'approved' || walkthrough.latestValid.data.visual_review_approved === true) {
          visualReviewStatus = 'approved'
        }
        if (hasOverflow || clsBad) {
          wtResponsiveFailReason = hasOverflow
            ? 'Sandbox browser walkthrough detected horizontal overflow'
            : 'Sandbox browser walkthrough exceeded CLS threshold (> 0.1)'
        } else if (
          walkthrough.latestValid.browser_verified !== false &&
          walkthrough.latestValid.screenshots_count > 0
        ) {
          wtResponsivePass = walkthrough.latestValid
        }
      }

      if (walkthrough.failed || explicit.status === 'failed' || wtResponsiveFailReason) {
        conditions.push({
          id: 'responsive_ui',
          label: '3. Responsive Layout & UI Craft',
          applicable: true,
          applicability_reason: 'Web UI requires desktop + mobile screenshots and zero overflow on deployed sandbox',
          status: 'failed',
          verification_scope: walkthrough.latestValid?.verification_scope ?? explicit.record?.verification_scope ?? null,
          evidence_source: walkthrough.latestValid?.source ?? explicit.record?.source ?? null,
          executed_at: walkthrough.latestValid?.executed_at ?? explicit.record?.executed_at ?? null,
          gaps: [wtResponsiveFailReason ?? 'Latest responsive/browser UI check failed'],
          next_command: nextCmd,
          visual_review_status: visualReviewStatus,
        })
      } else if (wtResponsivePass || explicit.status === 'passed') {
        const rec = wtResponsivePass ?? explicit.record!
        conditions.push({
          id: 'responsive_ui',
          label: '3. Responsive Layout & UI Craft',
          applicable: true,
          applicability_reason: 'Web UI requires desktop + mobile screenshots and zero overflow on deployed sandbox',
          status: 'passed',
          verification_scope: rec.verification_scope,
          evidence_source: rec.source,
          executed_at: rec.executed_at,
          gaps: [],
          next_command: null,
          visual_review_status: visualReviewStatus,
        })
      } else {
        conditions.push({
          id: 'responsive_ui',
          label: '3. Responsive Layout & UI Craft',
          applicable: true,
          applicability_reason: 'Web UI requires desktop + mobile screenshots and zero overflow on deployed sandbox',
          status: 'missing',
          verification_scope: null,
          evidence_source: null,
          executed_at: null,
          gaps: [
            'Missing current-version sandbox browser responsive verification with desktop + mobile screenshots (screenshots_count > 0)',
          ],
          next_command: nextCmd,
          visual_review_status: 'pending_human_review',
        })
      }
    }
  }

  // 4. Speed & Stability (project deploy verify --env sandbox or verified sandbox health/stability)
  {
    const nextCmd = 'aisaaskit project deploy verify --env sandbox --dir . --json'
    const explicit = checkExplicitGatePassOrFail(allWalkthroughAndCombined, 'stability', ['sandbox_deployed'], {
      requireReleaseId: true,
      requiredEnv: 'sandbox',
    })
    let latestStabFail: NormalizedEvidenceRecord | null = null
    let latestStabPass: NormalizedEvidenceRecord | null = null

    for (const rec of stabilityRecords) {
      if (rec.env && rec.env !== 'sandbox') continue
      if (isRelevantFailureForProjectEnv(rec, expectedProjectId, 'sandbox', currentReleaseId, effectiveCommitSha)) {
        if (!latestStabFail || rec.sort_ms > latestStabFail.sort_ms) latestStabFail = rec
      }
      const errs = validateEvidenceForCurrentVersion(rec, {
        expectedProjectId,
        requiredEnv: 'sandbox',
        allowedScopes: ['sandbox_deployed'],
        currentReleaseId,
        requireReleaseId: true,
        currentCommitSha: effectiveCommitSha,
        currentBuildDigest: effectiveBuildDigest,
      })
      const healthBad = rec.data.health_ok === false || rec.data.verified === false
      if (errs.length === 0 && !healthBad) {
        if (!latestStabPass || rec.sort_ms > latestStabPass.sort_ms) latestStabPass = rec
      } else if (errs.length > 0) {
        rejectedEvidence.push({ source: rec.source, reasons: errs })
      }
    }

    const bestPass = [latestStabPass, explicit.status === 'passed' ? explicit.record : null]
      .filter((r): r is NormalizedEvidenceRecord => r !== null)
      .sort((a, b) => b.sort_ms - a.sort_ms)[0] ?? null
    const bestFail = [latestStabFail, explicit.status === 'failed' ? explicit.record : null]
      .filter((r): r is NormalizedEvidenceRecord => r !== null)
      .sort((a, b) => b.sort_ms - a.sort_ms)[0] ?? null

    if (bestFail && (!bestPass || bestFail.sort_ms >= bestPass.sort_ms)) {
      conditions.push({
        id: 'stability',
        label: '4. Speed, Health & Sandbox Stability',
        applicable: true,
        applicability_reason: 'Always required to prove deployed sandbox health and bundle parity',
        status: 'failed',
        verification_scope: bestFail.verification_scope,
        evidence_source: bestFail.source,
        executed_at: bestFail.executed_at,
        gaps: [`Latest sandbox deploy verification failed (${bestFail.source})`],
        next_command: nextCmd,
      })
    } else if (bestPass) {
      conditions.push({
        id: 'stability',
        label: '4. Speed, Health & Sandbox Stability',
        applicable: true,
        applicability_reason: 'Always required to prove deployed sandbox health and bundle parity',
        status: 'passed',
        verification_scope: bestPass.verification_scope,
        evidence_source: bestPass.source,
        executed_at: bestPass.executed_at,
        gaps: [],
        next_command: null,
      })
    } else {
      conditions.push({
        id: 'stability',
        label: '4. Speed, Health & Sandbox Stability',
        applicable: true,
        applicability_reason: 'Always required to prove deployed sandbox health and bundle parity',
        status: 'missing',
        verification_scope: null,
        evidence_source: null,
        executed_at: null,
        gaps: ['Missing current-version sandbox project deploy verify / health readback evidence'],
        next_command: nextCmd,
      })
    }
  }

  // 5. Commercial Capability & Credits Cron
  {
    const nextCmd = 'aisaaskit project qa billing --mode sandbox --dir . --json'
    if (!isCommercialApp) {
      conditions.push({
        id: 'commercial_capability',
        label: '5. Commercial Billing & Credits Cron',
        applicable: false,
        applicability_reason: 'Non-commercial project (no billing, credits, or commerce capability declared)',
        status: 'not_applicable',
        verification_scope: null,
        evidence_source: null,
        executed_at: null,
        gaps: [],
        next_command: null,
      })
    } else {
      const explicit = checkExplicitGatePassOrFail(
        allWalkthroughAndCombined,
        'commercial_capability',
        ['payment_sandbox', 'local_miniflare', 'sandbox_deployed'],
        { requireReleaseId: false },
      )
      let latestBillFail: NormalizedEvidenceRecord | null = null
      let latestBillPass: NormalizedEvidenceRecord | null = null
      const billRejectReasons: string[] = []

      for (const rec of billingRecords) {
        if (isRelevantFailureForProjectEnv(rec, expectedProjectId, null, currentReleaseId, effectiveCommitSha)) {
          if (!latestBillFail || rec.sort_ms > latestBillFail.sort_ms) latestBillFail = rec
        }
        const errs = validateEvidenceForCurrentVersion(rec, {
          expectedProjectId,
          allowedScopes: ['payment_sandbox', 'local_miniflare'],
          currentReleaseId: rec.verification_scope === 'payment_sandbox' ? currentReleaseId : null,
          requireReleaseId: rec.verification_scope === 'payment_sandbox',
          currentCommitSha: effectiveCommitSha,
          currentBuildDigest: effectiveBuildDigest,
        })
        if (rec.runtime_verified !== true) {
          errs.push('runtime_verified_required')
        }
        if (errs.length === 0) {
          if (!latestBillPass || rec.sort_ms > latestBillPass.sort_ms) latestBillPass = rec
        } else {
          rejectedEvidence.push({ source: rec.source, reasons: errs })
          billRejectReasons.push(...errs)
        }
      }

      const bestPass = [latestBillPass, explicit.status === 'passed' ? explicit.record : null]
        .filter((r): r is NormalizedEvidenceRecord => r !== null)
        .sort((a, b) => b.sort_ms - a.sort_ms)[0] ?? null
      const bestFail = [latestBillFail, explicit.status === 'failed' ? explicit.record : null]
        .filter((r): r is NormalizedEvidenceRecord => r !== null)
        .sort((a, b) => b.sort_ms - a.sort_ms)[0] ?? null

      if (usesCredits && !creditsCronOk) {
        conditions.push({
          id: 'commercial_capability',
          label: '5. Commercial Billing & Credits Cron',
          applicable: true,
          applicability_reason: 'Monetized app requires runtime-verified billing E2E and credits cron maintenance',
          status: 'failed',
          verification_scope: null,
          evidence_source: null,
          executed_at: null,
          gaps: [`Credits cron maintenance incomplete: ${creditsCronMissing.join('; ')}`],
          next_command: 'aisaaskit project verify --dir . --json',
        })
      } else if (bestFail && (!bestPass || bestFail.sort_ms >= bestPass.sort_ms)) {
        conditions.push({
          id: 'commercial_capability',
          label: '5. Commercial Billing & Credits Cron',
          applicable: true,
          applicability_reason: 'Monetized app requires runtime-verified billing E2E and credits cron maintenance',
          status: 'failed',
          verification_scope: bestFail.verification_scope,
          evidence_source: bestFail.source,
          executed_at: bestFail.executed_at,
          gaps: [`Latest billing verification failed (${bestFail.source})`],
          next_command: nextCmd,
        })
      } else if (bestPass) {
        conditions.push({
          id: 'commercial_capability',
          label: '5. Commercial Billing & Credits Cron',
          applicable: true,
          applicability_reason: 'Monetized app requires runtime-verified billing E2E and credits cron maintenance',
          status: 'passed',
          verification_scope: bestPass.verification_scope,
          evidence_source: bestPass.source,
          executed_at: bestPass.executed_at,
          gaps: [],
          next_command: null,
        })
      } else {
        conditions.push({
          id: 'commercial_capability',
          label: '5. Commercial Billing & Credits Cron',
          applicable: true,
          applicability_reason: 'Monetized app requires runtime-verified billing E2E and credits cron maintenance',
          status: 'missing',
          verification_scope: null,
          evidence_source: null,
          executed_at: null,
          gaps: [
            billRejectReasons.length > 0
              ? `Billing evidence rejected (${Array.from(new Set(billRejectReasons)).slice(0, 3).join(', ')})`
              : 'Missing runtime-verified billing E2E evidence (preview/dry-run does not qualify)',
          ],
          next_command: nextCmd,
        })
      }
    }
  }

  // 6. Deliverable Output & Paywall Tightness
  {
    const nextCmd = 'aisaaskit project qa walkthrough --env sandbox --browser --dir . --json'
    const explicit = checkExplicitGatePassOrFail(allWalkthroughAndCombined, 'deliverable_output', ['sandbox_deployed'], {
      requireReleaseId: true,
      requiredEnv: 'sandbox',
    })
    let wtDeliverablePass: NormalizedEvidenceRecord | null = null
    if (walkthrough.latestValid) {
      const journeys = Array.isArray(walkthrough.latestValid.data.journeys)
        ? (walkthrough.latestValid.data.journeys as Array<Record<string, unknown>>)
        : []
      const hasRealBusinessDeliverable = journeys.some(
        (j) =>
          j.status === 'passed' &&
          (String(j.id ?? '').startsWith('business:') ||
            (Array.isArray(j.steps) && j.steps.length > 0)),
      )
      if (walkthrough.latestValid.data.deliverable_verified === true || hasRealBusinessDeliverable) {
        wtDeliverablePass = walkthrough.latestValid
      }
    }

    if (walkthrough.failed || explicit.status === 'failed') {
      conditions.push({
        id: 'deliverable_output',
        label: '6. Deliverable Output & Paywall Tightness',
        applicable: true,
        applicability_reason: 'Always required to prove users receive real output and paywall/access checks hold',
        status: 'failed',
        verification_scope: explicit.record?.verification_scope ?? null,
        evidence_source: explicit.record?.source ?? walkthrough.records[0]?.source ?? null,
        executed_at: explicit.record?.executed_at ?? walkthrough.records[0]?.executed_at ?? null,
        gaps: ['Latest deliverable/business journey verification failed'],
        next_command: nextCmd,
      })
    } else if (wtDeliverablePass || explicit.status === 'passed') {
      const rec = wtDeliverablePass ?? explicit.record!
      conditions.push({
        id: 'deliverable_output',
        label: '6. Deliverable Output & Paywall Tightness',
        applicable: true,
        applicability_reason: 'Always required to prove users receive real output and paywall/access checks hold',
        status: 'passed',
        verification_scope: rec.verification_scope,
        evidence_source: rec.source,
        executed_at: rec.executed_at,
        gaps: [],
        next_command: null,
      })
    } else {
      conditions.push({
        id: 'deliverable_output',
        label: '6. Deliverable Output & Paywall Tightness',
        applicable: true,
        applicability_reason: 'Always required to prove users receive real output and paywall/access checks hold',
        status: 'missing',
        verification_scope: null,
        evidence_source: null,
        executed_at: null,
        gaps: [
          'Missing current-version sandbox deliverable verification (real business journey / non-empty output / paywall boundary; static graph checks do not qualify)',
        ],
        next_command: nextCmd,
      })
    }
  }

  // 7. Endogenous Distribution Entry (Hosted MCP or Shareable/Embed Artifact)
  {
    const nextCmd = hasMcpServer
      ? `aisaaskit project qa mcp --url ${sandboxUrlHint.replace(/\/+$/, '')}/api/mcp --json`
      : 'aisaaskit project qa walkthrough --env sandbox --browser --dir . --json'
    if (isPrivateInternalApp) {
      conditions.push({
        id: 'distribution_entry',
        label: '7. Endogenous Distribution Entry (MCP / Share / Embed)',
        applicable: false,
        applicability_reason: 'Declared private/internal or distribution_applicable=false in .aisaas/profile.yaml',
        status: 'not_applicable',
        verification_scope: null,
        evidence_source: null,
        executed_at: null,
        gaps: [],
        next_command: null,
      })
    } else {
      const explicit = checkExplicitGatePassOrFail(
        allWalkthroughAndCombined,
        'distribution_entry',
        ['sandbox_deployed'],
        { requireReleaseId: true, requiredEnv: 'sandbox' },
      )
      let latestMcpFail: NormalizedEvidenceRecord | null = null
      let latestMcpPass: NormalizedEvidenceRecord | null = null
      for (const rec of mcpRecords) {
        if (isRelevantFailureForProjectEnv(rec, expectedProjectId, 'sandbox', currentReleaseId, effectiveCommitSha)) {
          if (!latestMcpFail || rec.sort_ms > latestMcpFail.sort_ms) latestMcpFail = rec
        }
        const errs = validateEvidenceForCurrentVersion(rec, {
          expectedProjectId,
          requiredEnv: 'sandbox',
          allowedScopes: ['sandbox_deployed'],
          currentReleaseId,
          requireReleaseId: true,
          currentCommitSha: effectiveCommitSha,
          currentBuildDigest: effectiveBuildDigest,
        })
        if (errs.length === 0) {
          if (!latestMcpPass || rec.sort_ms > latestMcpPass.sort_ms) latestMcpPass = rec
        } else {
          rejectedEvidence.push({ source: rec.source, reasons: errs })
        }
      }

      let wtDistPass: NormalizedEvidenceRecord | null = null
      if (walkthrough.latestValid) {
        const mcpProbe = walkthrough.latestValid.data.mcp_probe as Record<string, unknown> | undefined
        const journeys = Array.isArray(walkthrough.latestValid.data.journeys)
          ? (walkthrough.latestValid.data.journeys as Array<Record<string, unknown>>)
          : []
        const mcpJourneyPassed = journeys.some((j) => j.id === 'mcp-compliance' && j.status === 'passed')
        if (
          walkthrough.latestValid.data.distribution_verified === true ||
          mcpProbe?.passed === true ||
          mcpJourneyPassed
        ) {
          wtDistPass = walkthrough.latestValid
        }
      }

      const bestPass = [latestMcpPass, explicit.status === 'passed' ? explicit.record : null, wtDistPass]
        .filter((r): r is NormalizedEvidenceRecord => r !== null)
        .sort((a, b) => b.sort_ms - a.sort_ms)[0] ?? null
      const bestFail = [latestMcpFail, explicit.status === 'failed' ? explicit.record : null]
        .filter((r): r is NormalizedEvidenceRecord => r !== null)
        .sort((a, b) => b.sort_ms - a.sort_ms)[0] ?? null

      if (bestFail && (!bestPass || bestFail.sort_ms >= bestPass.sort_ms)) {
        conditions.push({
          id: 'distribution_entry',
          label: '7. Endogenous Distribution Entry (MCP / Share / Embed)',
          applicable: true,
          applicability_reason: 'Public products require at least one verified endogenous distribution loop (Hosted MCP or share/embed artifact)',
          status: 'failed',
          verification_scope: bestFail.verification_scope,
          evidence_source: bestFail.source,
          executed_at: bestFail.executed_at,
          gaps: [`Latest sandbox distribution/MCP check failed (${bestFail.source})`],
          next_command: nextCmd,
        })
      } else if (bestPass) {
        conditions.push({
          id: 'distribution_entry',
          label: '7. Endogenous Distribution Entry (MCP / Share / Embed)',
          applicable: true,
          applicability_reason: 'Public products require at least one verified endogenous distribution loop (Hosted MCP or share/embed artifact)',
          status: 'passed',
          verification_scope: bestPass.verification_scope,
          evidence_source: bestPass.source,
          executed_at: bestPass.executed_at,
          gaps: [],
          next_command: null,
        })
      } else {
        conditions.push({
          id: 'distribution_entry',
          label: '7. Endogenous Distribution Entry (MCP / Share / Embed)',
          applicable: true,
          applicability_reason: 'Public products require at least one verified endogenous distribution loop (Hosted MCP or share/embed artifact)',
          status: 'missing',
          verification_scope: null,
          evidence_source: null,
          executed_at: null,
          gaps: [
            'Missing current-version sandbox distribution entry verification (Hosted /api/mcp compliance or shareable/embeddable artifact)',
          ],
          next_command: nextCmd,
        })
      }
    }
  }

  const applicable = conditions.filter((c) => c.applicable)
  const passedCount = applicable.filter((c) => c.status === 'passed').length
  const failedCount = applicable.filter((c) => c.status === 'failed').length
  const missingCount = applicable.filter((c) => c.status === 'missing').length
  const notApplicableCount = conditions.length - applicable.length
  const readyForS4 =
    Boolean(validSandboxRelease) &&
    creditsCronOk &&
    applicable.length > 0 &&
    passedCount === applicable.length &&
    failedCount === 0 &&
    missingCount === 0

  return {
    ready_for_s4: readyForS4,
    current_sandbox_release: validSandboxRelease
      ? {
          release_id: validSandboxRelease.release_id!,
          project_id: validSandboxRelease.project_id!,
          env: 'sandbox',
          url: validSandboxRelease.url,
          commit_sha: validSandboxRelease.commit_sha,
          build_digest: validSandboxRelease.build_digest,
          deployed_at: validSandboxRelease.timestamp!,
        }
      : null,
    conditions,
    passed_count: passedCount,
    applicable_count: applicable.length,
    failed_count: failedCount,
    missing_count: missingCount,
    not_applicable_count: notApplicableCount,
    rejected_evidence: rejectedEvidence,
  }
}

export function evaluateProductionReadback(params: {
  dir: string
  expectedProjectId: string | null
  currentCommitSha: string | null
  currentProdBuildDigest: string | null
  prodReleaseEval: ReturnType<typeof evaluateCurrentReleaseSelection>
}): ProductionReadbackEvaluation {
  const { dir, expectedProjectId, currentCommitSha, currentProdBuildDigest, prodReleaseEval } = params
  const validRel = prodReleaseEval.validCurrentRelease

  if (!validRel) {
    return {
      has_valid_release: false,
      readback_passed: false,
      readback_failed: prodReleaseEval.latestReleaseFailed,
      latest_release_failed: prodReleaseEval.latestReleaseFailed,
      current_production_release: null,
      verification_scope: null,
      evidence_source: null,
      executed_at: null,
      gaps: prodReleaseEval.gaps,
      rejected_releases: prodReleaseEval.rejectedReleases,
    }
  }

  const readbackRecords = readEvidenceCandidates(dir, [
    '.aisaas/state/deploy-verify-production.json',
    '.aisaas/state/production-verify.json',
    '.aisaas/state/production-readback.json',
    '.aisaas/state/deploy-verify.json',
  ]).filter((r) => !r.env || r.env === 'production')

  const effectiveCommitSha = currentCommitSha ?? validRel.commit_sha
  const effectiveBuildDigest = currentProdBuildDigest ?? validRel.build_digest

  let latestFail: NormalizedEvidenceRecord | null = null
  let latestPass: NormalizedEvidenceRecord | null = null
  const gaps: string[] = []

  for (const rec of readbackRecords) {
    if (isRelevantFailureForProjectEnv(rec, expectedProjectId, 'production', validRel.release_id, effectiveCommitSha)) {
      if (!latestFail || rec.sort_ms > latestFail.sort_ms) latestFail = rec
    }
    const errs = validateEvidenceForCurrentVersion(rec, {
      expectedProjectId,
      requiredEnv: 'production',
      allowedScopes: ['production_readback'],
      currentReleaseId: validRel.release_id,
      requireReleaseId: true,
      currentCommitSha: effectiveCommitSha,
      currentBuildDigest: effectiveBuildDigest,
    })
    const healthBad = rec.data.health_ok === false || rec.data.verified === false
    if (errs.length === 0 && !healthBad) {
      if (!latestPass || rec.sort_ms > latestPass.sort_ms) latestPass = rec
    } else if (errs.length > 0) {
      gaps.push(`Rejected production readback ${rec.source}: ${errs.join(', ')}`)
    }
  }

  const inlinePassMs = validRel.inline_readback_verified ? (validRel.timestamp_ms ?? 0) : null
  const bestPassMs =
    latestPass && inlinePassMs !== null
      ? Math.max(latestPass.sort_ms, inlinePassMs)
      : latestPass
        ? latestPass.sort_ms
        : inlinePassMs

  const currentProductionRelease = {
    release_id: validRel.release_id!,
    project_id: validRel.project_id!,
    env: 'production' as const,
    url: validRel.url,
    commit_sha: validRel.commit_sha,
    build_digest: validRel.build_digest,
    deployed_at: validRel.timestamp!,
  }

  if (latestFail && (bestPassMs === null || latestFail.sort_ms >= bestPassMs)) {
    return {
      has_valid_release: true,
      readback_passed: false,
      readback_failed: true,
      latest_release_failed: false,
      current_production_release: currentProductionRelease,
      verification_scope: latestFail.verification_scope,
      evidence_source: latestFail.source,
      executed_at: latestFail.executed_at,
      gaps: [`Latest production readback failed (${latestFail.source})`],
      rejected_releases: prodReleaseEval.rejectedReleases,
    }
  }

  if (bestPassMs !== null) {
    const usedInline = !latestPass || (inlinePassMs !== null && inlinePassMs >= latestPass.sort_ms)
    return {
      has_valid_release: true,
      readback_passed: true,
      readback_failed: false,
      latest_release_failed: false,
      current_production_release: currentProductionRelease,
      verification_scope: 'production_readback',
      evidence_source: usedInline ? validRel.source_file : latestPass!.source,
      executed_at: usedInline ? validRel.timestamp : latestPass!.executed_at,
      gaps: [],
      rejected_releases: prodReleaseEval.rejectedReleases,
    }
  }

  return {
    has_valid_release: true,
    readback_passed: false,
    readback_failed: false,
    latest_release_failed: false,
    current_production_release: currentProductionRelease,
    verification_scope: null,
    evidence_source: null,
    executed_at: null,
    gaps:
      gaps.length > 0
        ? gaps
        : ['Production release recorded, but missing current-version production_readback verification (`aisaaskit project deploy verify --env production --dir . --json`)'],
    rejected_releases: prodReleaseEval.rejectedReleases,
  }
}

