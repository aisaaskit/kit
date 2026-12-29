import {
  EXIT_CODES,
  type AlwaysRequireHumanAction,
  type AutonomyLevel,
  type ExitCode,
  type Verdict,
} from '@aisaaskit/contracts'
import {
  BUILTIN_POLICY_CHANNELS,
  checkPolicyCompliance,
  loadBuiltinPolicyPack,
  type GameComplianceContext,
  type PolicyCheckReport,
  type PolicyPack,
} from './policy.js'
import {
  isMiniGameChannel,
  type DistributionChannel,
  type PolicyChannel,
} from '@aisaaskit/game-sdk'

export type PublishMode = 'preflight' | 'preview_upload' | 'official_submit'

export interface HumanApprovalGrant {
  approvedBy: string
  approvalToken: string
  approvedAt: string
}

export interface PublishGameRequest {
  slug: string
  channel: DistributionChannel
  mode: PublishMode
  complianceContext: GameComplianceContext
  policyPack?: PolicyPack
  autonomyLevel?: AutonomyLevel
  autoApprove?: boolean
  dryRun?: boolean
  bypassQualification?: boolean
  humanApproval?: HumanApprovalGrant | null
  previewUploader?: (params: {
    slug: string
    channel: DistributionChannel
    tool: string
  }) => { uploaded: boolean; previewVersion: string }
}

export type PublishDeliveryStatus =
  | 'uploaded'
  | 'bundle_preflight'
  | 'dry_run'
  | 'blocked'
  | 'failed'

export interface PublishGameResult {
  ok: boolean
  status: 'completed' | 'blocked' | 'failed'
  verdict: Verdict
  exitCode: ExitCode
  slug: string
  channel: DistributionChannel
  mode: PublishMode
  dryRun: boolean
  uploaded: boolean
  uploaderConfigured: boolean
  publishStage: PublishDeliveryStatus
  deliveryStatus: PublishDeliveryStatus
  a4GateTriggered: boolean
  requiredHumanAction: AlwaysRequireHumanAction | null
  preflight: PolicyCheckReport | null
  previewTool: string | null
  previewVersion: string | null
  manualUploadCommand: string | null
  uploadGuidance: string | null
  error: {
    code: string
    reason: string
    hint: string
  } | null
}

const A4_MINIGAME_ACTION: AlwaysRequireHumanAction = 'minigame_qualification_or_official_submit'

const A4_FORGED_PLACEHOLDER_RE =
  /(?:^|[-_.:])(?:test(?:ing)?|placeholder|none|null|undefined|dummy|fake|mock|todo|fixme|changeme|sample|example|bypass|xxx+)(?:$|[-_.:0-9])/i

const A4_TRIVIAL_SEQUENCE_RE =
  /^(?:0123456789|1234567890|9876543210|abcdefghijklmnopqrstuvwxyz|qwertyuiopasdfghjklzxcvbnm)+$/i

export function isValidA4ApprovalToken(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const tok = raw.trim()
  if (tok.length < 16 || /\s/.test(tok)) return false
  if (A4_FORGED_PLACEHOLDER_RE.test(tok)) return false
  if (A4_TRIVIAL_SEQUENCE_RE.test(tok)) return false

  const distinctChars = new Set(tok.toLowerCase()).size
  if (distinctChars < 8) return false

  for (let period = 1; period <= 4; period++) {
    const unit = tok.slice(0, period)
    if (unit.repeat(Math.ceil(tok.length / period)).slice(0, tok.length) === tok) {
      return false
    }
  }

  if (/^(?:hmac-sha256|ed25519|sha256|a4sig):[A-Za-z0-9._:-]{16,}$/i.test(tok)) {
    return true
  }
  if (/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{12,}$/.test(tok)) {
    return true
  }

  const hasLetter = /[A-Za-z]/.test(tok)
  const hasDigit = /[0-9]/.test(tok)
  if (!hasLetter || !hasDigit) return false

  const segments = tok.split(/[-_:]/).filter((s) => s.length > 0)
  if (segments.length >= 3) {
    return true
  }

  return tok.length >= 20 && distinctChars >= 10
}

function resolvePreviewTool(channel: DistributionChannel): string {
  switch (channel) {
    case 'wx':
      return 'miniprogram-ci'
    case 'tt':
      return 'bytedance-minigame-cli'
    case 'xhs':
      return 'xhs-minigame-cli'
    default:
      return 'bundle_preflight'
  }
}

function resolveManualUploadCommand(channel: DistributionChannel, slug: string): string {
  switch (channel) {
    case 'wx':
      return `npx miniprogram-ci upload --pp ./games/${slug}/build/wechatgame --pkp <private.key> --appid <wx-appid> --uv 1.0.0 -r 1`
    case 'tt':
      return `npx bytedance-minigame-cli upload --project ./games/${slug}/build/bytedance --version 1.0.0`
    case 'xhs':
      return `npx xhs-minigame-cli upload --project ./games/${slug}/build/xiaohongshu --version 1.0.0`
    case 'itch':
      return `butler push ./games/${slug}/build/web <itch-user>/${slug}:html5`
    default:
      return `aisaaskit game pack --slug ${slug} --channel ${channel} --zip-out .aisaas/packages/${slug}-${channel}.zip`
  }
}

function resolvePolicyPack(channel: DistributionChannel, override?: PolicyPack): PolicyPack | null {
  if (override) return override
  if (BUILTIN_POLICY_CHANNELS.includes(channel as PolicyChannel)) {
    return loadBuiltinPolicyPack(channel as PolicyChannel)
  }
  return null
}

function hasValidHumanApproval(grant?: HumanApprovalGrant | null): boolean {
  if (!grant) return false
  if (typeof grant.approvedBy !== 'string' || grant.approvedBy.trim().length === 0) return false
  if (typeof grant.approvedAt !== 'string' || grant.approvedAt.trim().length === 0) return false
  if (Number.isNaN(Date.parse(grant.approvedAt))) return false
  return isValidA4ApprovalToken(grant.approvalToken)
}

/**
 * Automates build preflight and preview upload (`miniprogram-ci` / ByteDance CLI / XHS CLI),
 * while enforcing the permanent A4 human approval gate on:
 *  1. Any attempt to bypass qualifications (`bypassQualification: true`) — strictly forbidden.
 *  2. Any `official_submit` without explicit signed human approval (`humanApproval`).
 * Neither `autonomyLevel: 'A3'` nor `autoApprove: true` can bypass A4.
 */
export function publishGame(request: PublishGameRequest): PublishGameResult {
  const dryRun = request.dryRun === true
  const previewTool = resolvePreviewTool(request.channel)
  const uploaderConfigured = typeof request.previewUploader === 'function'
  const manualCmd = resolveManualUploadCommand(request.channel, request.slug)

  // Hard A4 Redline #1: Qualification bypass is permanently forbidden.
  if (request.bypassQualification === true) {
    return {
      ok: false,
      status: 'blocked',
      verdict: 'failed',
      exitCode: EXIT_CODES.FORBIDDEN,
      slug: request.slug,
      channel: request.channel,
      mode: request.mode,
      dryRun,
      uploaded: false,
      uploaderConfigured,
      publishStage: 'blocked',
      deliveryStatus: 'blocked',
      a4GateTriggered: true,
      requiredHumanAction: A4_MINIGAME_ACTION,
      preflight: null,
      previewTool,
      previewVersion: null,
      manualUploadCommand: null,
      uploadGuidance: null,
      error: {
        code: 'A4_QUALIFICATION_BYPASS_FORBIDDEN',
        reason:
          'Qualification checks (entity, 软著, ISBN/版号, ICP备案) are permanent A4 redlines and cannot be bypassed automatically',
        hint: 'Complete required qualifications manually and run `game policy check` before publishing.',
      },
    }
  }

  // Run policy preflight
  const policyPack = resolvePolicyPack(request.channel, request.policyPack)
  const preflight = policyPack
    ? checkPolicyCompliance(request.complianceContext, policyPack)
    : null

  // For preflight or preview_upload: non-A4 technical errors fail the gate;
  // for preview_upload on mini-games, A4-only qualification rules (like ICP/软著) don't block local DevTools preview if only A4 items are pending?
  // Wait: if preflight has non-A4 failures (e.g. >4MB or missing XHS shim or missing privacy popup), block preview too!
  if (preflight && !preflight.ok) {
    const nonA4Failures = preflight.failedRules.filter((r) => !r.a4HumanOnly)
    const shouldBlock =
      request.mode === 'official_submit' ||
      request.mode === 'preflight' ||
      nonA4Failures.length > 0

    if (shouldBlock) {
      const triggeredA4 = preflight.a4Blockers.length > 0 && request.mode === 'official_submit'
      const stage: PublishDeliveryStatus = triggeredA4 ? 'blocked' : 'failed'
      return {
        ok: false,
        status: triggeredA4 ? 'blocked' : 'failed',
        verdict: 'failed',
        exitCode: triggeredA4 ? EXIT_CODES.AWAITING_AUTH : EXIT_CODES.GATE_FAILED,
        slug: request.slug,
        channel: request.channel,
        mode: request.mode,
        dryRun,
        uploaded: false,
        uploaderConfigured,
        publishStage: stage,
        deliveryStatus: stage,
        a4GateTriggered: triggeredA4,
        requiredHumanAction: triggeredA4 ? A4_MINIGAME_ACTION : null,
        preflight,
        previewTool,
        previewVersion: null,
        manualUploadCommand: null,
        uploadGuidance: null,
        error: {
          code: triggeredA4 ? 'A4_QUALIFICATION_INCOMPLETE' : 'POLICY_PREFLIGHT_FAILED',
          reason: `Policy preflight failed (${preflight.failedRules.map((r) => r.ruleId).join(', ')})`,
          hint: 'Resolve all failing policy rules and re-run `game policy check`.',
        },
      }
    }
  }

  // Mode: preflight only
  if (request.mode === 'preflight') {
    return {
      ok: true,
      status: 'completed',
      verdict: 'passed',
      exitCode: EXIT_CODES.OK,
      slug: request.slug,
      channel: request.channel,
      mode: request.mode,
      dryRun,
      uploaded: false,
      uploaderConfigured,
      publishStage: dryRun ? 'dry_run' : 'bundle_preflight',
      deliveryStatus: dryRun ? 'dry_run' : 'bundle_preflight',
      a4GateTriggered: false,
      requiredHumanAction: null,
      preflight,
      previewTool,
      previewVersion: null,
      manualUploadCommand: null,
      uploadGuidance: null,
      error: null,
    }
  }

  // Mode: preview_upload (automated preview upload via configured vendor CLI, or honest bundle_preflight when unconfigured)
  if (request.mode === 'preview_upload') {
    if (dryRun) {
      return {
        ok: true,
        status: 'completed',
        verdict: 'passed',
        exitCode: EXIT_CODES.OK,
        slug: request.slug,
        channel: request.channel,
        mode: request.mode,
        dryRun: true,
        uploaded: false,
        uploaderConfigured,
        publishStage: 'dry_run',
        deliveryStatus: 'dry_run',
        a4GateTriggered: false,
        requiredHumanAction: null,
        preflight,
        previewTool,
        previewVersion: 'dry-run-preview',
        manualUploadCommand: null,
        uploadGuidance: null,
        error: null,
      }
    }

    if (!request.previewUploader) {
      return {
        ok: true,
        status: 'completed',
        verdict: 'passed',
        exitCode: EXIT_CODES.OK,
        slug: request.slug,
        channel: request.channel,
        mode: request.mode,
        dryRun: false,
        uploaded: false,
        uploaderConfigured: false,
        publishStage: 'bundle_preflight',
        deliveryStatus: 'bundle_preflight',
        a4GateTriggered: false,
        requiredHumanAction: null,
        preflight,
        previewTool,
        previewVersion: null,
        manualUploadCommand: manualCmd,
        uploadGuidance: `No remote previewUploader is configured for "${request.channel}" (uploaderConfigured=false, uploaded=false). Local bundle preflight passed; run external CLI to upload preview: ${manualCmd}`,
        error: null,
      }
    }

    const uploadRes = request.previewUploader({
      slug: request.slug,
      channel: request.channel,
      tool: previewTool,
    })

    return {
      ok: uploadRes.uploaded,
      status: uploadRes.uploaded ? 'completed' : 'failed',
      verdict: uploadRes.uploaded ? 'passed' : 'failed',
      exitCode: uploadRes.uploaded ? EXIT_CODES.OK : EXIT_CODES.EXECUTION_FAILED,
      slug: request.slug,
      channel: request.channel,
      mode: request.mode,
      dryRun: false,
      uploaded: uploadRes.uploaded,
      uploaderConfigured: true,
      publishStage: uploadRes.uploaded ? 'uploaded' : 'failed',
      deliveryStatus: uploadRes.uploaded ? 'uploaded' : 'failed',
      a4GateTriggered: false,
      requiredHumanAction: null,
      preflight,
      previewTool,
      previewVersion: uploadRes.previewVersion,
      manualUploadCommand: null,
      uploadGuidance: null,
      error: uploadRes.uploaded
        ? null
        : {
            code: 'PREVIEW_UPLOAD_FAILED',
            reason: `Preview upload via ${previewTool} failed`,
            hint: 'Check local platform CLI credentials and network access.',
          },
    }
  }

  // Hard A4 Redline #2: official_submit ALWAYS requires explicit human approval!
  // Neither A3 autonomy nor autoApprove can bypass this gate.
  const requiresA4 =
    isMiniGameChannel(request.channel) ||
    Boolean(policyPack?.a4_required_actions.includes(A4_MINIGAME_ACTION))

  if (requiresA4 && !hasValidHumanApproval(request.humanApproval)) {
    return {
      ok: false,
      status: 'blocked',
      verdict: 'inconclusive',
      exitCode: EXIT_CODES.AWAITING_AUTH,
      slug: request.slug,
      channel: request.channel,
      mode: request.mode,
      dryRun,
      uploaded: false,
      uploaderConfigured,
      publishStage: 'blocked',
      deliveryStatus: 'blocked',
      a4GateTriggered: true,
      requiredHumanAction: A4_MINIGAME_ACTION,
      preflight,
      previewTool,
      previewVersion: null,
      manualUploadCommand: null,
      uploadGuidance: null,
      error: {
        code: 'A4_HUMAN_APPROVAL_REQUIRED',
        reason: `Official submission to "${request.channel}" is gated by A4 (${A4_MINIGAME_ACTION}) and requires explicit human approval`,
        hint: 'Use mode="preview_upload" for automated DevTools preview, then obtain explicit human approval for official submission.',
      },
    }
  }

  if (dryRun) {
    return {
      ok: true,
      status: 'completed',
      verdict: 'passed',
      exitCode: EXIT_CODES.OK,
      slug: request.slug,
      channel: request.channel,
      mode: request.mode,
      dryRun: true,
      uploaded: false,
      uploaderConfigured,
      publishStage: 'dry_run',
      deliveryStatus: 'dry_run',
      a4GateTriggered: false,
      requiredHumanAction: requiresA4 ? A4_MINIGAME_ACTION : null,
      preflight,
      previewTool,
      previewVersion: `dry-run-official-${request.slug}`,
      manualUploadCommand: null,
      uploadGuidance: null,
      error: null,
    }
  }

  if (request.previewUploader) {
    const uploadRes = request.previewUploader({
      slug: request.slug,
      channel: request.channel,
      tool: previewTool,
    })
    return {
      ok: uploadRes.uploaded,
      status: uploadRes.uploaded ? 'completed' : 'failed',
      verdict: uploadRes.uploaded ? 'passed' : 'failed',
      exitCode: uploadRes.uploaded ? EXIT_CODES.OK : EXIT_CODES.EXECUTION_FAILED,
      slug: request.slug,
      channel: request.channel,
      mode: request.mode,
      dryRun: false,
      uploaded: uploadRes.uploaded,
      uploaderConfigured: true,
      publishStage: uploadRes.uploaded ? 'uploaded' : 'failed',
      deliveryStatus: uploadRes.uploaded ? 'uploaded' : 'failed',
      a4GateTriggered: false,
      requiredHumanAction: requiresA4 ? A4_MINIGAME_ACTION : null,
      preflight,
      previewTool,
      previewVersion: uploadRes.previewVersion,
      manualUploadCommand: null,
      uploadGuidance: null,
      error: uploadRes.uploaded
        ? null
        : {
            code: 'OFFICIAL_UPLOAD_FAILED',
            reason: `Official upload via ${previewTool} failed`,
            hint: 'Check local platform CLI credentials and network access.',
          },
    }
  }

  return {
    ok: true,
    status: 'completed',
    verdict: 'passed',
    exitCode: EXIT_CODES.OK,
    slug: request.slug,
    channel: request.channel,
    mode: request.mode,
    dryRun: false,
    uploaded: false,
    uploaderConfigured: false,
    publishStage: 'bundle_preflight',
    deliveryStatus: 'bundle_preflight',
    a4GateTriggered: false,
    requiredHumanAction: requiresA4 ? A4_MINIGAME_ACTION : null,
    preflight,
    previewTool,
    previewVersion: null,
    manualUploadCommand: manualCmd,
    uploadGuidance: `No remote uploader is configured for "${request.channel}" (uploaderConfigured=false, uploaded=false). Upload manually via: ${manualCmd}`,
    error: null,
  }
}
