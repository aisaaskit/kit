import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { sha256Hex } from '@aisaaskit/core'
import {
  ALWAYS_REQUIRE_HUMAN,
  DurableMemorySchema,
  EXIT_CODES,
  PolicyFeedbackSchema,
  type DurableMemory,
  type ExitCode,
  type PolicyFeedback,
  type Verdict,
} from '@aisaaskit/contracts'
import { PolicyChannelSchema, type PolicyChannel } from '@aisaaskit/game-sdk'

export const PolicyRuleCategorySchema = z.enum([
  'qualification',
  'license',
  'copyright',
  'icp',
  'age_rating',
  'privacy',
  'anti_addiction',
  'package_budget',
  'content_redline',
  'monetization',
  'submission_throttle',
  'account_isolation',
  'adsense_preflight',
  'runtime_compliance',
  'custom_feedback',
])
export type PolicyRuleCategory = z.infer<typeof PolicyRuleCategorySchema>

export const PolicyRuleSchema = z.object({
  id: z.string().min(1),
  category: PolicyRuleCategorySchema,
  severity: z.enum(['error', 'warning']),
  title: z.string().min(1),
  description: z.string().min(1),
  check_key: z.string().min(1),
  expected: z.unknown(),
  a4_human_only: z.boolean().default(false),
  source_ticket_id: z.string().optional(),
  forbidden_pattern: z.string().optional(),
})
export type PolicyRule = z.infer<typeof PolicyRuleSchema>

export const PolicyPackSchema = z.object({
  schema_version: z.literal(1),
  channel: PolicyChannelSchema,
  display_name: z.string().min(1),
  version: z.string().min(1),
  updated_at: z.string().datetime(),
  source_url: z.string().url(),
  qualifications: z.object({
    supported_entities: z.array(z.string()),
    iaa_requires_isbn_license: z.boolean(),
    iap_requires_isbn_license: z.boolean(),
    requires_software_copyright: z.boolean(),
    requires_icp_filing: z.boolean(),
    supported_age_ratings: z.array(z.string()),
    requires_privacy_popup: z.boolean(),
    requires_anti_addiction_for_iap: z.boolean(),
  }),
  package_limits: z.object({
    max_main_bytes: z.number().int().positive(),
    max_total_bytes: z.number().int().positive(),
  }),
  a4_required_actions: z.array(z.enum(ALWAYS_REQUIRE_HUMAN)).default([]),
  rules: z.array(PolicyRuleSchema),
})
export type PolicyPack = z.infer<typeof PolicyPackSchema>

export const BUILTIN_POLICY_CHANNELS: readonly PolicyChannel[] = [
  'wx',
  'tt',
  'xhs',
  'playgama',
  'crazygames',
  'gd',
  'y8',
  'kongregate',
  'itch',
  'poki',
  'adsense',
]

export function loadBuiltinPolicyPack(channel: PolicyChannel): PolicyPack {
  const primary = new URL(`./policies/${channel}.json`, import.meta.url)
  const fallbacks = [
    new URL(`../../src/services/game/policies/${channel}.json`, import.meta.url),
    new URL(`../../../src/services/game/policies/${channel}.json`, import.meta.url),
  ]
  const url = [primary, ...fallbacks].find((candidate) => existsSync(candidate)) ?? primary
  const raw = JSON.parse(readFileSync(url, 'utf8'))
  return PolicyPackSchema.parse(raw)
}

export function loadAllBuiltinPolicyPacks(): Record<PolicyChannel, PolicyPack> {
  const result = {} as Record<PolicyChannel, PolicyPack>
  for (const channel of BUILTIN_POLICY_CHANNELS) {
    result[channel] = loadBuiltinPolicyPack(channel)
  }
  return result
}

export interface PolicyPackDiff {
  channel: PolicyChannel
  fromVersion: string
  toVersion: string
  versionChanged: boolean
  addedRules: PolicyRule[]
  removedRules: PolicyRule[]
  modifiedRules: Array<{ before: PolicyRule; after: PolicyRule }>
  qualificationChanges: string[]
  packageLimitChanges: string[]
  hasBreakingChanges: boolean
  affectedGameSlugs: string[]
}

export function diffPolicyPack(
  before: PolicyPack,
  after: PolicyPack,
  registeredGames: readonly { slug: string; channels?: readonly string[] }[] = [],
): PolicyPackDiff {
  const beforeMap = new Map(before.rules.map((r) => [r.id, r]))
  const afterMap = new Map(after.rules.map((r) => [r.id, r]))

  const addedRules: PolicyRule[] = []
  const removedRules: PolicyRule[] = []
  const modifiedRules: Array<{ before: PolicyRule; after: PolicyRule }> = []

  for (const rule of after.rules) {
    const prev = beforeMap.get(rule.id)
    if (!prev) {
      addedRules.push(rule)
    } else if (JSON.stringify(prev) !== JSON.stringify(rule)) {
      modifiedRules.push({ before: prev, after: rule })
    }
  }
  for (const rule of before.rules) {
    if (!afterMap.has(rule.id)) {
      removedRules.push(rule)
    }
  }

  const qualificationChanges: string[] = []
  for (const key of Object.keys(before.qualifications) as Array<keyof PolicyPack['qualifications']>) {
    if (JSON.stringify(before.qualifications[key]) !== JSON.stringify(after.qualifications[key])) {
      qualificationChanges.push(
        `${key}: ${JSON.stringify(before.qualifications[key])} -> ${JSON.stringify(after.qualifications[key])}`,
      )
    }
  }

  const packageLimitChanges: string[] = []
  if (before.package_limits.max_main_bytes !== after.package_limits.max_main_bytes) {
    packageLimitChanges.push(
      `max_main_bytes: ${before.package_limits.max_main_bytes} -> ${after.package_limits.max_main_bytes}`,
    )
  }
  if (before.package_limits.max_total_bytes !== after.package_limits.max_total_bytes) {
    packageLimitChanges.push(
      `max_total_bytes: ${before.package_limits.max_total_bytes} -> ${after.package_limits.max_total_bytes}`,
    )
  }

  const hasBreakingChanges =
    addedRules.some((r) => r.severity === 'error') ||
    modifiedRules.some((m) => m.after.severity === 'error') ||
    qualificationChanges.length > 0 ||
    after.package_limits.max_main_bytes < before.package_limits.max_main_bytes

  const affectedGameSlugs =
    addedRules.length > 0 ||
    modifiedRules.length > 0 ||
    qualificationChanges.length > 0 ||
    packageLimitChanges.length > 0
      ? registeredGames
          .filter((g) => !g.channels || g.channels.length === 0 || g.channels.includes(after.channel))
          .map((g) => g.slug)
          .sort()
      : []

  return {
    channel: after.channel,
    fromVersion: before.version,
    toVersion: after.version,
    versionChanged: before.version !== after.version,
    addedRules,
    removedRules,
    modifiedRules,
    qualificationChanges,
    packageLimitChanges,
    hasBreakingChanges,
    affectedGameSlugs,
  }
}

export interface GameComplianceContext {
  slug: string
  entityType?: 'personal' | 'enterprise' | 'individual_business' | 'none'
  monetization?: 'iaa' | 'iap' | 'free'
  hasIsbnLicense?: boolean
  hasSoftwareCopyright?: boolean
  hasIcpFiling?: boolean
  ageRating?: string
  hasPrivacyPopup?: boolean
  hasAntiAddiction?: boolean
  mainPackageBytes?: number
  hasXhsShim?: boolean
  hasIncentivizedShare?: boolean
  usesDirectLocalStorage?: boolean
  hasBlurPauseAndResume?: boolean
  firstSubmissionBatchSize?: number
  socialAccountIsolated?: boolean
  usesAiAssets?: boolean
  aiDisclosed?: boolean
  itchNoPaymentsSelected?: boolean
  hasOutboundOrCrossPromo?: boolean
  thinPageRatio?: number
  hasTrustPages?: boolean
  hasPlaceholderCopy?: boolean
  hasAdsTxt?: boolean
  hasKidsPageAds?: boolean
  sourceCorpus?: string
  customFlags?: Record<string, boolean>
}

export interface PolicyRuleEvaluation {
  ruleId: string
  title: string
  category: PolicyRuleCategory
  severity: 'error' | 'warning'
  passed: boolean
  a4HumanOnly: boolean
  message: string
  sourceTicketId?: string
}

export interface PolicyCheckReport {
  ok: boolean
  exitCode: ExitCode
  verdict: Verdict
  slug: string
  channel: PolicyChannel
  policyVersion: string
  passedRules: PolicyRuleEvaluation[]
  failedRules: PolicyRuleEvaluation[]
  warnings: PolicyRuleEvaluation[]
  a4Blockers: string[]
}

function evaluateRule(rule: PolicyRule, ctx: GameComplianceContext): { passed: boolean; message: string } {
  switch (rule.check_key) {
    case 'entityType': {
      const allowed = Array.isArray(rule.expected) ? (rule.expected as string[]) : []
      const ok = Boolean(ctx.entityType && allowed.includes(ctx.entityType))
      return {
        passed: ok,
        message: ok
          ? `Entity type "${ctx.entityType}" is accepted`
          : `Entity type "${ctx.entityType ?? 'none'}" not in allowed list [${allowed.join(', ')}]`,
      }
    }
    case 'iapRequiresIsbn': {
      if (ctx.monetization === 'iap') {
        const ok = ctx.hasIsbnLicense === true
        return {
          passed: ok,
          message: ok
            ? 'IAP game has valid ISBN / 版号 license'
            : 'IAP monetization requires valid ISBN / 版号 license (use pure IAA if without 版号)',
        }
      }
      return { passed: true, message: 'Pure IAA / free game is exempt from ISBN / 版号' }
    }
    case 'hasSoftwareCopyright': {
      const ok = ctx.hasSoftwareCopyright === true
      return {
        passed: ok,
        message: ok ? 'Software copyright (软著) verified' : 'Missing software copyright (软著) proof',
      }
    }
    case 'hasIcpFiling': {
      const ok = ctx.hasIcpFiling === true
      return {
        passed: ok ? true : false,
        message: ok ? 'Mini-game ICP filing verified' : 'Missing MIIT mini-game ICP filing (小游戏备案)',
      }
    }
    case 'ageRating': {
      const allowed = Array.isArray(rule.expected) ? (rule.expected as string[]) : []
      const ok = Boolean(ctx.ageRating && allowed.includes(ctx.ageRating))
      return {
        passed: ok,
        message: ok
          ? `Age rating "${ctx.ageRating}" declared`
          : `Missing or unsupported age rating "${ctx.ageRating ?? ''}" (expected ${allowed.join('/')})`,
      }
    }
    case 'hasPrivacyPopup': {
      const ok = ctx.hasPrivacyPopup === true
      return {
        passed: ok,
        message: ok ? 'Privacy consent popup present' : 'Missing required privacy authorization popup',
      }
    }
    case 'antiAddictionCompliant': {
      const required = ctx.monetization === 'iap' || ctx.hasAntiAddiction !== undefined
      const ok = !required || ctx.hasAntiAddiction === true
      return {
        passed: ok,
        message: ok
          ? 'Anti-addiction compliance satisfied'
          : 'Missing anti-addiction (防沉迷) integration',
      }
    }
    case 'mainPackageBytesMax': {
      const limit = typeof rule.expected === 'number' ? rule.expected : 4 * 1024 * 1024
      const bytes = ctx.mainPackageBytes ?? 0
      const ok = bytes <= limit
      return {
        passed: ok,
        message: ok
          ? `Main package ${bytes} bytes <= ${limit} bytes`
          : `Main package ${bytes} bytes exceeds ${limit} bytes limit`,
      }
    }
    case 'hasXhsShim': {
      const ok = ctx.hasXhsShim === true
      return {
        passed: ok,
        message: ok ? 'XHS wx -> xhs compatibility shim present' : 'Missing XHS wx -> xhs shim in game.js',
      }
    }
    case 'noIncentivizedShare': {
      const ok = ctx.hasIncentivizedShare !== true
      return {
        passed: ok,
        message: ok ? 'No forced/incentivized share gating detected' : 'Incentivized share detected (forbidden)',
      }
    }
    case 'forbidDirectLocalStorage': {
      const ok = ctx.usesDirectLocalStorage !== true
      return {
        passed: ok,
        message: ok
          ? 'No direct localStorage usage (Playgama compliant)'
          : 'Direct localStorage usage detected (forbidden by Playgama)',
      }
    }
    case 'hasBlurPauseAndResume': {
      const ok = ctx.hasBlurPauseAndResume === true
      return {
        passed: ok,
        message: ok ? 'Blur/visibilitychange pause & resume verified' : 'Missing blur auto-pause or resume handling',
      }
    }
    case 'firstSubmissionBatchMax': {
      const maxBatch = typeof rule.expected === 'number' ? rule.expected : 2
      const count = ctx.firstSubmissionBatchSize ?? 1
      const ok = count <= maxBatch
      return {
        passed: ok,
        message: ok
          ? `First submission batch size ${count} <= ${maxBatch} flagships`
          : `First submission batch size ${count} exceeds flagship throttle (${maxBatch})`,
      }
    }
    case 'socialAccountIsolated': {
      const ok = ctx.socialAccountIsolated !== false
      return {
        passed: ok,
        message: ok
          ? 'Project-isolated social/developer account confirmed'
          : 'Shared cross-project social account violates account isolation rule',
      }
    }
    case 'aiContentCompliant': {
      if (!ctx.usesAiAssets) {
        return { passed: true, message: 'No AI-generated assets used' }
      }
      if (rule.expected === 'prohibited') {
        return { passed: false, message: 'Channel strictly prohibits AI-generated content' }
      }
      const ok = ctx.aiDisclosed === true
      return {
        passed: ok,
        message: ok
          ? 'AI-assisted assets explicitly disclosed'
          : 'AI-assisted assets must be disclosed for overseas portal compliance',
      }
    }
    case 'itchNewAccountNoPayments': {
      const ok = ctx.itchNoPaymentsSelected !== false
      return {
        passed: ok,
        message: ok
          ? 'itch.io new account uses No payments for clean indexing'
          : 'New itch.io account enabled payments before initial indexing trust',
      }
    }
    case 'noOutboundOrCrossPromo': {
      const ok = ctx.hasOutboundOrCrossPromo !== true
      return {
        passed: ok,
        message: ok
          ? 'Zero outbound links or cross-promotion in portal bundle'
          : 'Outbound link or cross-promotion found in portal bundle',
      }
    }
    case 'thinPageRatioMax': {
      const maxRatio = typeof rule.expected === 'number' ? rule.expected : 0.3
      const ratio = ctx.thinPageRatio ?? 0
      const ok = ratio <= maxRatio
      return {
        passed: ok,
        message: ok
          ? `Thin page ratio ${(ratio * 100).toFixed(1)}% <= ${(maxRatio * 100).toFixed(1)}%`
          : `Thin page ratio ${(ratio * 100).toFixed(1)}% exceeds AdSense ${(maxRatio * 100).toFixed(1)}% threshold`,
      }
    }
    case 'hasTrustPages': {
      const ok = ctx.hasTrustPages === true
      return {
        passed: ok,
        message: ok
          ? 'Trust chain pages (About/Privacy/Terms/Contact) verified'
          : 'Missing required trust pages for AdSense review',
      }
    }
    case 'zeroPlaceholderCopy': {
      const ok = ctx.hasPlaceholderCopy !== true
      return {
        passed: ok,
        message: ok ? 'Zero placeholder copy detected' : 'Placeholder/Lorem/TBD copy detected on indexable page',
      }
    }
    case 'hasAdsTxt': {
      const ok = ctx.hasAdsTxt === true
      return {
        passed: ok,
        message: ok ? 'Valid /ads.txt present' : 'Missing /ads.txt file',
      }
    }
    case 'zeroKidsPageAds': {
      const ok = ctx.hasKidsPageAds !== true
      return {
        passed: ok,
        message: ok ? 'Kids/school pages have zero ads' : 'Ad scripts detected on kids/school pages',
      }
    }
    default: {
      // Dynamic rejection-feedback rule check (via forbidden_pattern on sourceCorpus or customFlags)
      if (rule.forbidden_pattern && ctx.sourceCorpus !== undefined) {
        let regex: RegExp
        try {
          regex = new RegExp(rule.forbidden_pattern, 'i')
        } catch (err) {
          return {
            passed: false,
            message: `Invalid forbidden_pattern regex "${rule.forbidden_pattern}" in rule "${rule.id}": ${(err as Error).message}`,
          }
        }
        if (regex.test(ctx.sourceCorpus)) {
          return {
            passed: false,
            message: `Matched feedback-derived forbidden pattern /${rule.forbidden_pattern}/ (${rule.title})`,
          }
        }
      }
      if (ctx.customFlags && Object.prototype.hasOwnProperty.call(ctx.customFlags, rule.check_key)) {
        const ok = ctx.customFlags[rule.check_key] === true
        return {
          passed: ok,
          message: ok
            ? `Custom preflight rule "${rule.id}" satisfied`
            : `Custom preflight rule "${rule.id}" failed: ${rule.description}`,
        }
      }
      // If a custom feedback rule has no explicit pass flag and no clean corpus verified, fail safe!
      if (rule.category === 'custom_feedback') {
        const ok = Boolean(rule.forbidden_pattern && ctx.sourceCorpus !== undefined)
        return {
          passed: ok,
          message: ok
            ? `Feedback rule "${rule.id}" passed against source corpus`
            : `Unverified feedback rule "${rule.id}": set customFlags["${rule.check_key}"]=true or provide sourceCorpus`,
        }
      }
      return { passed: true, message: `Rule "${rule.id}" skipped (unknown check_key)` }
    }
  }
}

export function checkPolicyCompliance(
  ctx: GameComplianceContext,
  policyPack: PolicyPack,
): PolicyCheckReport {
  const passedRules: PolicyRuleEvaluation[] = []
  const failedRules: PolicyRuleEvaluation[] = []
  const warnings: PolicyRuleEvaluation[] = []
  const a4Blockers: string[] = []

  for (const rule of policyPack.rules) {
    const res = evaluateRule(rule, ctx)
    const evaluation: PolicyRuleEvaluation = {
      ruleId: rule.id,
      title: rule.title,
      category: rule.category,
      severity: rule.severity,
      passed: res.passed,
      a4HumanOnly: rule.a4_human_only,
      message: res.message,
      sourceTicketId: rule.source_ticket_id,
    }

    if (res.passed) {
      passedRules.push(evaluation)
    } else if (rule.severity === 'warning') {
      warnings.push(evaluation)
    } else {
      failedRules.push(evaluation)
      if (rule.a4_human_only) {
        a4Blockers.push(rule.id)
      }
    }
  }

  const ok = failedRules.length === 0
  return {
    ok,
    exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.GATE_FAILED,
    verdict: ok ? 'passed' : 'failed',
    slug: ctx.slug,
    channel: policyPack.channel,
    policyVersion: policyPack.version,
    passedRules,
    failedRules,
    warnings,
    a4Blockers,
  }
}

function bumpPatchVersion(version: string): string {
  const parts = version.split('.').map((p) => Number.parseInt(p, 10))
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    return `${version}.1`
  }
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`
}

function slugifyToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
}

export interface RecordRejectionFeedbackOptions {
  forbiddenPattern?: string
  memoryScope?: 'project' | 'platform'
  nowIso?: string
}

export interface RejectionFeedbackResult {
  feedback: PolicyFeedback
  newRule: PolicyRule
  updatedPolicyPack: PolicyPack
  memoryEntry: DurableMemory
  diff: PolicyPackDiff
}

/**
 * Rejection-feedback loop:
 * Validates rejection input against PolicyFeedbackSchema, derives a new automated
 * preflight rule appended to a version-bumped PolicyPack, and produces a verified
 * DurableMemory entry bound to `ticket_id`.
 */
export function recordRejectionFeedback(
  policyPack: PolicyPack,
  rawFeedback: PolicyFeedback,
  options: RecordRejectionFeedbackOptions = {},
): RejectionFeedbackResult {
  const feedback = PolicyFeedbackSchema.parse(rawFeedback)
  const nowIso = options.nowIso ?? new Date().toISOString()
  const hashSuffix = sha256Hex(`${feedback.channel}:${feedback.ticket_id}:${feedback.rejection_reason}`).slice(0, 8)
  const token = slugifyToken(feedback.proposed_rule_id ?? feedback.rejection_reason) || hashSuffix
  const ruleId = feedback.proposed_rule_id ?? `${policyPack.channel}.feedback.${token}`
  const checkKey = `feedback_${slugifyToken(ruleId)}`

  const newRule: PolicyRule = PolicyRuleSchema.parse({
    id: ruleId,
    category: 'custom_feedback',
    severity: 'error',
    title: `Rejection preflight guard (${feedback.ticket_id})`,
    description: `Derived from ${policyPack.channel} review rejection: ${feedback.rejection_reason}`,
    check_key: checkKey,
    expected: true,
    a4_human_only: false,
    source_ticket_id: feedback.ticket_id,
    forbidden_pattern: options.forbiddenPattern,
  })

  const nextVersion = bumpPatchVersion(policyPack.version)
  const existingWithoutDup = policyPack.rules.filter((r) => r.id !== newRule.id)
  const updatedPolicyPack: PolicyPack = PolicyPackSchema.parse({
    ...policyPack,
    version: nextVersion,
    updated_at: nowIso,
    rules: [...existingWithoutDup, newRule],
  })

  const evidenceRefs =
    feedback.evidence_refs.length > 0
      ? feedback.evidence_refs
      : [`policy-feedback://${policyPack.channel}/${feedback.ticket_id}`]

  const memoryEntry: DurableMemory = DurableMemorySchema.parse({
    memory_id: `mem-${policyPack.channel}-${hashSuffix}`,
    scope: options.memoryScope ?? 'project',
    project_id: feedback.project_id,
    ticket_id: feedback.ticket_id,
    symptoms: [`review_rejection_${policyPack.channel}`, ruleId],
    summary: `[${policyPack.channel}] Review rejected: ${feedback.rejection_reason}. Added preflight rule ${ruleId} in policy v${nextVersion}.`,
    evidence_refs: evidenceRefs,
    effective_version: nextVersion,
    status: 'active',
    created_at: nowIso,
  })

  const diff = diffPolicyPack(policyPack, updatedPolicyPack)

  return {
    feedback,
    newRule,
    updatedPolicyPack,
    memoryEntry,
    diff,
  }
}
