import { createHash, randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  CLS_THRESHOLD,
  type EmptyHeroSubmitProbeResult,
  type PlaywrightFailedRequest,
  type PlaywrightPageRole,
  type VisualLayoutCheckFinding,
  type VisualLayoutDomSnapshot,
  type ZeroJsDomSnapshot,
} from './types.js'
import {
  evaluateCrossRouteHeaderAlignment,
  evaluateCrossRouteShellAlignment,
  evaluateVisualLayoutSnapshot,
  evaluateZeroJsSnapshot,
} from './visual.js'
import type { FourStateInteractionProbeResult } from './interaction-probe.js'

export const CAPTURE_MANIFEST_SCHEMA = 'aisaas.qa.capture-manifest/v1' as const

export const BLIND_REVIEW_PACKET_SCHEMA = 'aisaas.qa.blind-review-packet/v1' as const

export const REQUIRED_BLIND_CRITIQUE_DIMENSIONS = [
  'domain_taste_and_brand_fit',
  'header_nav_and_layout_geometry',
  'above_the_fold_focus_and_cta_gravity',
  'typographic_authority_and_visual_hierarchy',
  'domain_sample_realism_and_microcopy',
  'interactive_flow_states_and_deliverable_craft',
  'bespoke_visual_asset_craft',
  'responsive_ergonomics_and_zero_ai_slop',
] as const

export type BlindCritiqueDimensionId = (typeof REQUIRED_BLIND_CRITIQUE_DIMENSIONS)[number]

const SECRET_KEY_EXACT_RE =
  /^(?:authorization|cookie|cookies|set_cookie|api_key|api_keys|apikey|access_token|refresh_token|id_token|token|tokens|secret|secrets|client_secret|private_key|signing_key|encryption_key|access_key|credential|credentials|password|passwd|pwd|session|sessions|session_id|aisaas_session)$/i

const DANGEROUS_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_EVALUATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024

const MIN_OBSERVED_EVIDENCE_CHARS = 12
const MIN_PASSING_DIMENSION_SCORE = 4

export type EvidenceScreenshotState = 'landing' | 'deliverable' | 'error'

export interface EvidenceBundleScreenshotInput {
  viewport: string
  state?: EvidenceScreenshotState
  file_path: string
}

export interface EvidenceBundlePageInput {
  path: string
  role?: PlaywrightPageRole
  url: string
  status: number | null
  cls_score: number
  console_errors: string[]
  page_errors: string[]
  failed_requests: PlaywrightFailedRequest[]
  csp_violations: string[]
  desktop_snapshot?: VisualLayoutDomSnapshot
  compact_desktop_snapshot?: VisualLayoutDomSnapshot
  mobile_snapshot?: VisualLayoutDomSnapshot
  zero_js_snapshot?: ZeroJsDomSnapshot
  empty_hero_probe?: EmptyHeroSubmitProbeResult
  hidden_override_selectors?: string[]
  four_state_probe?: FourStateInteractionProbeResult
  screenshots?: EvidenceBundleScreenshotInput[]
}

export interface CaptureManifestArtifact {
  artifact_id: string
  kind: 'screenshot'
  route: string
  viewport: string
  state: EvidenceScreenshotState
  rel_path: string
  sha256: string
  bytes: number
}

export interface CaptureManifestPageRecord {
  path: string
  role: PlaywrightPageRole
  url: string
  status: number | null
  cls_score: number
  console_errors: string[]
  page_errors: string[]
  failed_requests: PlaywrightFailedRequest[]
  csp_violations: string[]
  desktop_snapshot?: VisualLayoutDomSnapshot
  compact_desktop_snapshot?: VisualLayoutDomSnapshot
  mobile_snapshot?: VisualLayoutDomSnapshot
  zero_js_snapshot?: ZeroJsDomSnapshot
  empty_hero_probe?: EmptyHeroSubmitProbeResult
  hidden_override_selectors?: string[]
  four_state_probe?: FourStateInteractionProbeResult
}

export interface CaptureManifestV1 {
  schema_version: typeof CAPTURE_MANIFEST_SCHEMA
  bundle_id: string
  project_id: string
  env: string
  target_url: string
  captured_at: string
  commit_sha: string | null
  build_digest: string | null
  app_graph_digest: string | null
  redactions_count: number
  non_browser_failures?: string[]
  prod_guard_stops?: Array<{ id: string; detail: string }>
  pages: CaptureManifestPageRecord[]
  artifacts: CaptureManifestArtifact[]
}

export interface WriteWalkthroughEvidenceBundleOptions {
  bundleDir: string
  bundleId?: string
  projectId: string
  env: string
  targetUrl: string
  commitSha?: string | null
  buildDigest?: string | null
  appGraphDigest?: string | null
  copyScreenshots?: boolean
  capturedAt?: string
  non_browser_failures?: string[]
  prod_guard_stops?: Array<{ id: string; detail: string }>
  pages: EvidenceBundlePageInput[]
}

export interface BlindReviewPacketArtifact {
  rel_path: string
  viewport: string
  state: EvidenceScreenshotState
  sha256: string
  route: string
}

export interface BlindFirstTimeReviewPacketV1 {
  schema_version: typeof BLIND_REVIEW_PACKET_SCHEMA
  bundle_id: string
  target_env: string
  routes: string[]
  artifacts: BlindReviewPacketArtifact[]
  required_8_dimensions: readonly BlindCritiqueDimensionId[]
  blind_review_rules: {
    zero_source_context: true
    author_self_review_forbidden: true
    min_passing_score_per_dimension: number
    score_range: readonly [number, number]
    min_observed_evidence_chars: number
    instructions: string
  }
}

export interface WriteWalkthroughEvidenceBundleResult {
  manifest: CaptureManifestV1
  manifest_path: string
  blind_review_packet: BlindFirstTimeReviewPacketV1
  blind_review_packet_path: string
}

export interface ReevaluateEvidenceBundleOptions {
  bundleDir: string
  evaluationId?: string
  clsThreshold?: number
  requireScreenshots?: boolean
}

export type BundleEvaluationVerdict = 'passed' | 'failed' | 'inconclusive'

export type BundleVerificationStatus = 'passed' | 'failed' | 'unverified'

export type BundleEvaluationReasonCode =
  | 'EVALUATION_PASSED'
  | 'EVALUATION_GATES_FAILED'
  | 'BUNDLE_INTEGRITY_UNVERIFIED'
  | 'PROD_GUARD_STOPPED'

export interface BundleEvaluationResult {
  evaluation_id: string
  bundle_id: string
  verdict: BundleEvaluationVerdict
  verification_status: BundleVerificationStatus
  reason_code: BundleEvaluationReasonCode
  integrity_verified: boolean
  integrity_errors: string[]
  unverified_reasons?: string[]
  cls_threshold: number
  visual_layout_checks: VisualLayoutCheckFinding[]
  failures: string[]
  evaluated_at: string
  evaluation_path: string
}

export type BundleComparisonOutcome = 'improved' | 'regressed' | 'unchanged' | 'inconclusive'

export interface BundleEvaluationComparison {
  bundle_id: string
  baseline_evaluation_id: string
  candidate_evaluation_id: string
  verdict_changed: boolean
  baseline_verdict: BundleEvaluationVerdict
  candidate_verdict: BundleEvaluationVerdict
  resolved_failures: string[]
  new_failures: string[]
  outcome: BundleComparisonOutcome
}

export interface BlindCritiqueDimensionScoreInput {
  dimension_id: BlindCritiqueDimensionId | string
  score: number
  artifact_ref: string
  observed_evidence: string
}

export interface BlindCritiqueReceipt {
  bundle_id: string
  reviewer_session_id?: string
  reviewer_agent_id?: string
  reviewed_at?: string
  dimensions: BlindCritiqueDimensionScoreInput[]
}

export interface ValidateBlindCritiqueOptions {
  authorSessionId?: string
  authorAgentId?: string
}

export interface BlindCritiqueBlockingFinding {
  code: 'UI_CRAFT_BLIND_CRITIQUE_P1'
  severity: 'P1'
  dimension_id: string
  score: number
  artifact_ref: string
  observed_evidence: string
  message: string
}

export type BlindCritiqueReasonCode =
  | 'BLIND_CRITIQUE_PASSED'
  | 'AUTHOR_SELF_REVIEW_FORBIDDEN'
  | 'BUNDLE_ID_MISMATCH'
  | 'INCOMPLETE_DIMENSIONS'
  | 'INVALID_DIMENSION_SCORE'
  | 'NUMERIC_SCORE_WITHOUT_EVIDENCE'
  | 'DIMENSION_SCORE_BELOW_THRESHOLD'

export interface BlindCritiqueValidationResult {
  passed: boolean
  valid: boolean
  reason_code: BlindCritiqueReasonCode
  errors: string[]
  missing_dimensions: string[]
  unverified_dimensions: string[]
  failing_dimensions: string[]
  average_score: number | null
  p1_blocking_findings: BlindCritiqueBlockingFinding[]
}

function normalizeSecretKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-.]+/g, '_')
    .toLowerCase()
}

function redactSecretsInString(input: string, counter?: { count: number }): string {
  const bump = () => {
    if (counter) counter.count += 1
    return '[REDACTED]'
  }

  let out = input
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, () => bump())
  out = out.replace(/\b(Authorization\s*:\s*)Basic\s+[A-Za-z0-9._~+/=-]+/gi, (_m, prefix: string) => `${prefix}${bump()}`)
  out = out.replace(
    /\bBasic\s+(?=[A-Za-z0-9+/]*(?:[0-9+/=]|[a-z][A-Z]))[A-Za-z0-9+/]{8,}={0,2}\b/g,
    () => bump(),
  )
  out = out.replace(/\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}(?:\.[A-Za-z0-9_-]+)?/g, () => bump())
  out = out.replace(/\b(?:[sr]k[-_]|whsec_)[A-Za-z0-9_-]{12,}\b/g, () => bump())
  out = out.replace(/\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, (_m, proto: string) => `${proto}${bump()}@`)
  out = out.replace(/\b(?:__Host-)?aisaas_session\s*=\s*[^\s;,"']+/gi, () => bump())
  out = out.replace(
    /\b(?:session_id|access_token|refresh_token|id_token|api_key|apikey|client_secret|password|token|secret|jwt|x-amz-signature)\s*=\s*[^\s&;,"']+/gi,
    () => bump(),
  )
  out = out.replace(/([?&])code=[^\s&;,"']+/gi, (_m, sepChar: string) => `${sepChar}code=${bump()}`)
  out = out.replace(
    /("(?:access_token|refresh_token|id_token|api_key|apikey|client_secret|private_key|signing_key|encryption_key|access_key|password|passwd|pwd|secret|token|authorization|cookie|set_cookie|aisaas_session)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi,
    (_m, prefix: string, val: string, suffix: string) =>
      val === '[REDACTED]' ? _m : `${prefix}${bump()}${suffix}`,
  )
  return out
}

function isNonEmptySecretValue(val: unknown): boolean {
  if (typeof val === 'string') {
    return val.trim().length > 0 && val !== '[REDACTED]'
  }
  if (Array.isArray(val)) {
    return val.length > 0
  }
  if (val !== null && typeof val === 'object') {
    return Object.keys(val as Record<string, unknown>).length > 0
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return true
  }
  return false
}

/**
 * Recursively redacts Bearer/Basic tokens, JWTs (`eyJ...`), API secret keys (`sk-...`, `sk_live_...`, `rk_live_...`, `whsec_...`),
 * URL credentials/query secrets, JSON secret values, and session cookies (`aisaas_session=...`) across strings, arrays, and objects,
 * incrementing `counter.count` for every redacted occurrence.
 */
export function redactEvidenceSecrets(value: unknown, counter?: { count: number }): unknown {
  if (typeof value === 'string') {
    return redactSecretsInString(value, counter)
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactEvidenceSecrets(item, counter))
  }

  const out: Record<string, unknown> = {}
  for (const [key, entryVal] of Object.entries(value as Record<string, unknown>)) {
    if (DANGEROUS_PROTOTYPE_KEYS.has(key)) {
      continue
    }
    const normalizedKey = normalizeSecretKey(key)
    if (SECRET_KEY_EXACT_RE.test(normalizedKey) && isNonEmptySecretValue(entryVal)) {
      if (counter) counter.count += 1
      out[key] = '[REDACTED]'
      continue
    }
    out[key] = redactEvidenceSecrets(entryVal, counter)
  }
  return out
}

function computeSha256AndBytes(filePath: string): { sha256: string; bytes: number } {
  const buf = readFileSync(filePath)
  const sha256 = createHash('sha256').update(buf).digest('hex')
  return { sha256, bytes: buf.byteLength }
}

function toPosixRelativePath(fromDir: string, targetPath: string): string {
  return relative(fromDir, targetPath).split(sep).join('/')
}

function isOutsideDirectory(baseDir: string, candidatePath: string): boolean {
  const rel = relative(baseDir, candidatePath)
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

function sanitizeBlindArtifactRelPath(rawRelPath: string): string {
  const normalized = rawRelPath.replace(/\\/g, '/')
  if (
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../') ||
    isAbsolute(normalized)
  ) {
    return basename(normalized)
  }
  return normalized
}

/**
 * Builds a zero-source-context blind review packet for a first-time visitor / independent critic.
 * Explicitly strips source file paths, git commit SHAs, build/AppGraph digests, and internal Design Briefs.
 */
export function buildBlindFirstTimeReviewPacket(
  manifest: CaptureManifestV1,
): BlindFirstTimeReviewPacketV1 {
  const seenRoutes = new Set<string>()
  const routes: string[] = []
  for (const page of manifest.pages) {
    if (!seenRoutes.has(page.path)) {
      seenRoutes.add(page.path)
      routes.push(page.path)
    }
  }

  return {
    schema_version: BLIND_REVIEW_PACKET_SCHEMA,
    bundle_id: manifest.bundle_id,
    target_env: manifest.env,
    routes,
    artifacts: manifest.artifacts.map((art) => ({
      rel_path: sanitizeBlindArtifactRelPath(art.rel_path),
      viewport: art.viewport,
      state: art.state,
      sha256: art.sha256,
      route: art.route,
    })),
    required_8_dimensions: [...REQUIRED_BLIND_CRITIQUE_DIMENSIONS],
    blind_review_rules: {
      zero_source_context: true,
      author_self_review_forbidden: true,
      min_passing_score_per_dimension: MIN_PASSING_DIMENSION_SCORE,
      score_range: [1, 5],
      min_observed_evidence_chars: MIN_OBSERVED_EVIDENCE_CHARS,
      instructions:
        'Evaluate solely from a first-time visitor perspective by inspecting the captured PNG artifacts. Author self-review is forbidden. Score all 8 required dimensions with integers 1..5, citing a valid artifact_ref (rel_path or sha256) and >= 12 chars of concrete visual observation per dimension. Any dimension < 4 blocks release as P1.',
    },
  }
}

/**
 * Seals an immutable walkthrough capture bundle (`capture_manifest.json` + self-contained screenshots +
 * `blind_review_packet.json`) with cryptographic SHA-256 artifact digests and strict secret redaction.
 */
export function writeWalkthroughEvidenceBundle(
  opts: WriteWalkthroughEvidenceBundleOptions,
): WriteWalkthroughEvidenceBundleResult {
  const absBundleDir = resolve(opts.bundleDir)
  mkdirSync(absBundleDir, { recursive: true })
  const realBundleDir = realpathSync(absBundleDir)

  const bundleId =
    opts.bundleId?.trim() || `bundle-${Date.now()}-${randomBytes(4).toString('hex')}`
  const copyScreenshots = opts.copyScreenshots !== false
  const screenshotsDir = join(absBundleDir, 'screenshots')
  const claimedDestNames = new Map<string, string>()

  // Pre-populate claimedDestNames with existing files in screenshots/ so external copies never overwrite them.
  if (existsSync(screenshotsDir)) {
    for (const existingName of readdirSync(screenshotsDir)) {
      claimedDestNames.set(existingName, resolve(screenshotsDir, existingName))
    }
  }
  // Pre-populate claimedDestNames with any in-bundle screenshot paths (so later in-bundle shots cannot be clobbered).
  for (const page of opts.pages) {
    for (const shot of page.screenshots ?? []) {
      const srcAbs = resolve(shot.file_path)
      if (!isOutsideDirectory(absBundleDir, srcAbs) && dirname(srcAbs) === screenshotsDir) {
        claimedDestNames.set(basename(srcAbs), srcAbs)
      }
    }
  }

  const artifacts: CaptureManifestArtifact[] = []
  let artifactCounter = 0

  for (const page of opts.pages) {
    for (const shot of page.screenshots ?? []) {
      const srcAbs = resolve(shot.file_path)
      if (!existsSync(srcAbs)) continue

      let isSymlinkEscaping = false
      let isSymlink = false
      try {
        const lst = lstatSync(srcAbs)
        isSymlink = lst.isSymbolicLink()
        if (isSymlink) {
          const realSrc = realpathSync(srcAbs)
          if (isOutsideDirectory(realBundleDir, realSrc)) {
            isSymlinkEscaping = true
          }
        }
      } catch {
        continue
      }

      const isOutside = isOutsideDirectory(absBundleDir, srcAbs) || isSymlinkEscaping
      if (isSymlinkEscaping && !copyScreenshots) {
        throw new Error(
          `Refusing to reference symlink screenshot escaping bundle directory: ${shot.file_path}`,
        )
      }

      let finalAbs = srcAbs
      if (copyScreenshots && (isOutside || isSymlink)) {
        mkdirSync(screenshotsDir, { recursive: true })
        const rawBase = basename(srcAbs)
        let targetName = rawBase
        const existingSource = claimedDestNames.get(targetName)
        const candidateAbs = join(screenshotsDir, targetName)
        const needsDisambiguate =
          (isSymlink && candidateAbs === srcAbs) ||
          (existingSource !== undefined && existingSource !== srcAbs) ||
          (existingSource === undefined && existsSync(candidateAbs))

        if (needsDisambiguate) {
          const ext = extname(rawBase)
          const stem = ext ? rawBase.slice(0, -ext.length) : rawBase
          let suffix = 2
          while (true) {
            const nextName = `${stem}-${suffix}${ext}`
            const nextOwner = claimedDestNames.get(nextName)
            const nextAbs = join(screenshotsDir, nextName)
            const takenByOther =
              (isSymlink && nextAbs === srcAbs) ||
              (nextOwner !== undefined && nextOwner !== srcAbs) ||
              (nextOwner === undefined && existsSync(nextAbs))
            if (!takenByOther) {
              targetName = nextName
              break
            }
            suffix += 1
          }
        }

        const alreadyCopiedSameSource =
          claimedDestNames.get(targetName) === srcAbs &&
          !isSymlink &&
          existsSync(join(screenshotsDir, targetName))
        claimedDestNames.set(targetName, srcAbs)
        finalAbs = join(screenshotsDir, targetName)
        if (!alreadyCopiedSameSource) {
          copyFileSync(srcAbs, finalAbs)
        }
      }

      const { sha256, bytes } = computeSha256AndBytes(finalAbs)
      artifactCounter += 1
      artifacts.push({
        artifact_id: `art-${artifactCounter}`,
        kind: 'screenshot',
        route: page.path,
        viewport: shot.viewport,
        state: shot.state ?? 'landing',
        rel_path: toPosixRelativePath(absBundleDir, finalAbs),
        sha256,
        bytes,
      })
    }
  }

  const redactionCounter = { count: 0 }
  const redactedTargetUrl = redactEvidenceSecrets(opts.targetUrl, redactionCounter) as string
  const rawPageRecords: CaptureManifestPageRecord[] = opts.pages.map((p) => ({
    path: p.path,
    role: p.role ?? 'public',
    url: p.url,
    status: p.status,
    cls_score: p.cls_score,
    console_errors: [...p.console_errors],
    page_errors: [...p.page_errors],
    failed_requests: p.failed_requests.map((r) => ({ ...r })),
    csp_violations: [...p.csp_violations],
    ...(p.desktop_snapshot ? { desktop_snapshot: p.desktop_snapshot } : {}),
    ...(p.compact_desktop_snapshot ? { compact_desktop_snapshot: p.compact_desktop_snapshot } : {}),
    ...(p.mobile_snapshot ? { mobile_snapshot: p.mobile_snapshot } : {}),
    ...(p.zero_js_snapshot ? { zero_js_snapshot: p.zero_js_snapshot } : {}),
    ...(p.empty_hero_probe ? { empty_hero_probe: p.empty_hero_probe } : {}),
    ...(p.hidden_override_selectors
      ? { hidden_override_selectors: [...p.hidden_override_selectors] }
      : {}),
    ...(p.four_state_probe ? { four_state_probe: p.four_state_probe } : {}),
  }))

  const redactedPages = redactEvidenceSecrets(
    rawPageRecords,
    redactionCounter,
  ) as CaptureManifestPageRecord[]

  const redactedNonBrowserFailures = opts.non_browser_failures
    ? (redactEvidenceSecrets([...opts.non_browser_failures], redactionCounter) as string[])
    : undefined
  const redactedProdGuardStops = opts.prod_guard_stops
    ? (redactEvidenceSecrets(
        opts.prod_guard_stops.map((s) => ({ ...s })),
        redactionCounter,
      ) as Array<{ id: string; detail: string }>)
    : undefined

  const manifest: CaptureManifestV1 = {
    schema_version: CAPTURE_MANIFEST_SCHEMA,
    bundle_id: bundleId,
    project_id: opts.projectId,
    env: opts.env,
    target_url: redactedTargetUrl,
    captured_at: opts.capturedAt ?? new Date().toISOString(),
    commit_sha: opts.commitSha ?? null,
    build_digest: opts.buildDigest ?? null,
    app_graph_digest: opts.appGraphDigest ?? null,
    redactions_count: redactionCounter.count,
    ...(redactedNonBrowserFailures ? { non_browser_failures: redactedNonBrowserFailures } : {}),
    ...(redactedProdGuardStops ? { prod_guard_stops: redactedProdGuardStops } : {}),
    pages: redactedPages,
    artifacts,
  }

  const manifestPath = join(absBundleDir, 'capture_manifest.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const blindReviewPacket = buildBlindFirstTimeReviewPacket(manifest)
  const blindReviewPacketPath = join(absBundleDir, 'blind_review_packet.json')
  writeFileSync(blindReviewPacketPath, `${JSON.stringify(blindReviewPacket, null, 2)}\n`, 'utf8')

  return {
    manifest,
    manifest_path: manifestPath,
    blind_review_packet: blindReviewPacket,
    blind_review_packet_path: blindReviewPacketPath,
  }
}

function assertSafeEvaluationsDir(absBundleDir: string, evaluationsDir: string): void {
  if (existsSync(evaluationsDir)) {
    const lst = lstatSync(evaluationsDir)
    if (lst.isSymbolicLink()) {
      throw new Error(
        `Refusing to write evaluation records through symlinked evaluations directory: ${evaluationsDir}`,
      )
    }
    if (!lst.isDirectory()) {
      throw new Error(`Evaluations path is not a directory: ${evaluationsDir}`)
    }
    if (existsSync(absBundleDir)) {
      const realBundleDir = realpathSync(absBundleDir)
      const realEvalDir = realpathSync(evaluationsDir)
      if (isOutsideDirectory(realBundleDir, realEvalDir)) {
        throw new Error(
          `Evaluations directory escapes bundle root: ${evaluationsDir}`,
        )
      }
    }
  }
}

function allocateUniqueEvaluationFile(
  absBundleDir: string,
  evaluationsDir: string,
  requestedId?: string,
): { evaluationId: string; evaluationPath: string } {
  assertSafeEvaluationsDir(absBundleDir, evaluationsDir)
  mkdirSync(evaluationsDir, { recursive: true })
  assertSafeEvaluationsDir(absBundleDir, evaluationsDir)

  if (requestedId !== undefined && requestedId.trim() !== '') {
    const clean = requestedId.trim()
    if (!VALID_EVALUATION_ID_RE.test(clean) || clean.includes('..')) {
      throw new Error(
        `Invalid evaluationId "${clean}": must match ${VALID_EVALUATION_ID_RE.source} and contain no "..".`,
      )
    }
    const candidatePath = join(evaluationsDir, `${clean}.json`)
    if (!existsSync(candidatePath)) {
      return { evaluationId: clean, evaluationPath: candidatePath }
    }
    const disambiguated = `${clean}-${randomBytes(3).toString('hex')}`
    return {
      evaluationId: disambiguated,
      evaluationPath: join(evaluationsDir, `${disambiguated}.json`),
    }
  }

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const genId = `eval-${Date.now()}-${randomBytes(3).toString('hex')}`
    const candidatePath = join(evaluationsDir, `${genId}.json`)
    if (!existsSync(candidatePath)) {
      return { evaluationId: genId, evaluationPath: candidatePath }
    }
  }
  const fallbackId = `eval-${Date.now()}-${randomBytes(6).toString('hex')}`
  return {
    evaluationId: fallbackId,
    evaluationPath: join(evaluationsDir, `${fallbackId}.json`),
  }
}

function attachRoutePathToChecks(
  checks: readonly VisualLayoutCheckFinding[],
  routePath: string,
): VisualLayoutCheckFinding[] {
  return checks.map((chk) => ({
    ...chk,
    details: {
      path: routePath,
      ...(chk.details ?? {}),
    },
  }))
}

/**
 * Purely offline re-evaluator (zero browser, zero network):
 * 1. Verifies `capture_manifest.json` schema and SHA-256 integrity of every recorded screenshot artifact.
 *    Missing/tampered artifacts (or 0 screenshots when `requireScreenshots !== false`) never pass and
 *    return `BUNDLE_INTEGRITY_UNVERIFIED` (`verdict: 'inconclusive'`, `verification_status: 'unverified'`).
 * 2. Re-runs visual layout, zero-JS FOUC, cross-route header/shell alignment, CLS, runtime error,
 *    and 4-state slop microcopy checks against captured snapshots.
 * 3. Persists an immutable evaluation record to `<bundleDir>/evaluations/${evaluation_id}.json`.
 */
export function reevaluateWalkthroughEvidenceBundle(
  opts: ReevaluateEvidenceBundleOptions,
): BundleEvaluationResult {
  const absBundleDir = resolve(opts.bundleDir)
  const manifestPath = join(absBundleDir, 'capture_manifest.json')
  const evaluationsDir = join(absBundleDir, 'evaluations')
  const clsThreshold = opts.clsThreshold ?? CLS_THRESHOLD
  const requireScreenshots = opts.requireScreenshots !== false
  const evaluatedAt = new Date().toISOString()

  assertSafeEvaluationsDir(absBundleDir, evaluationsDir)

  const persistResult = (
    draft: Omit<BundleEvaluationResult, 'evaluation_id' | 'evaluation_path' | 'evaluated_at'>,
  ): BundleEvaluationResult => {
    const { evaluationId, evaluationPath } = allocateUniqueEvaluationFile(
      absBundleDir,
      evaluationsDir,
      opts.evaluationId,
    )
    const full: BundleEvaluationResult = {
      evaluation_id: evaluationId,
      ...draft,
      evaluated_at: evaluatedAt,
      evaluation_path: evaluationPath,
    }
    writeFileSync(evaluationPath, `${JSON.stringify(full, null, 2)}\n`, 'utf8')
    return full
  }

  if (!existsSync(manifestPath)) {
    const msg = `Missing capture_manifest.json in ${absBundleDir}`
    return persistResult({
      bundle_id: 'unknown',
      verdict: 'inconclusive',
      verification_status: 'unverified',
      reason_code: 'BUNDLE_INTEGRITY_UNVERIFIED',
      integrity_verified: false,
      integrity_errors: [msg],
      cls_threshold: clsThreshold,
      visual_layout_checks: [],
      failures: [msg],
    })
  }

  const realBundleDir = realpathSync(absBundleDir)

  try {
    const manifestStat = lstatSync(manifestPath)
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      const msg = 'capture_manifest.json must be a regular file inside the bundle directory'
      return persistResult({
        bundle_id: 'unknown',
        verdict: 'inconclusive',
        verification_status: 'unverified',
        reason_code: 'BUNDLE_INTEGRITY_UNVERIFIED',
        integrity_verified: false,
        integrity_errors: [msg],
        cls_threshold: clsThreshold,
        visual_layout_checks: [],
        failures: [msg],
      })
    }
    if (isOutsideDirectory(realBundleDir, realpathSync(manifestPath))) {
      const msg = 'capture_manifest.json escapes bundle directory'
      return persistResult({
        bundle_id: 'unknown',
        verdict: 'inconclusive',
        verification_status: 'unverified',
        reason_code: 'BUNDLE_INTEGRITY_UNVERIFIED',
        integrity_verified: false,
        integrity_errors: [msg],
        cls_threshold: clsThreshold,
        visual_layout_checks: [],
        failures: [msg],
      })
    }
  } catch (err) {
    const msg = `Failed to stat capture_manifest.json: ${err instanceof Error ? err.message : String(err)}`
    return persistResult({
      bundle_id: 'unknown',
      verdict: 'inconclusive',
      verification_status: 'unverified',
      reason_code: 'BUNDLE_INTEGRITY_UNVERIFIED',
      integrity_verified: false,
      integrity_errors: [msg],
      cls_threshold: clsThreshold,
      visual_layout_checks: [],
      failures: [msg],
    })
  }

  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
  } catch (err) {
    const msg = `Failed to parse capture_manifest.json: ${err instanceof Error ? err.message : String(err)}`
    return persistResult({
      bundle_id: 'unknown',
      verdict: 'inconclusive',
      verification_status: 'unverified',
      reason_code: 'BUNDLE_INTEGRITY_UNVERIFIED',
      integrity_verified: false,
      integrity_errors: [msg],
      cls_threshold: clsThreshold,
      visual_layout_checks: [],
      failures: [msg],
    })
  }

  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    const msg = 'Invalid capture_manifest.json: root must be a JSON object'
    return persistResult({
      bundle_id: 'unknown',
      verdict: 'inconclusive',
      verification_status: 'unverified',
      reason_code: 'BUNDLE_INTEGRITY_UNVERIFIED',
      integrity_verified: false,
      integrity_errors: [msg],
      cls_threshold: clsThreshold,
      visual_layout_checks: [],
      failures: [msg],
    })
  }

  const manifest = parsedRaw as Partial<CaptureManifestV1>
  const bundleId = typeof manifest.bundle_id === 'string' && manifest.bundle_id ? manifest.bundle_id : 'unknown'
  const integrityErrors: string[] = []

  if (manifest.schema_version !== CAPTURE_MANIFEST_SCHEMA) {
    integrityErrors.push(
      `Unsupported schema_version "${String(manifest.schema_version)}" (expected "${CAPTURE_MANIFEST_SCHEMA}")`,
    )
  }

  if (!Array.isArray(manifest.pages)) {
    integrityErrors.push('Invalid capture_manifest.json: "pages" must be an array')
  } else if (manifest.pages.length === 0) {
    integrityErrors.push('Invalid capture_manifest.json: "pages" must contain at least one page')
  } else {
    for (let i = 0; i < manifest.pages.length; i += 1) {
      const pageEntry = manifest.pages[i]
      if (!pageEntry || typeof pageEntry !== 'object' || Array.isArray(pageEntry)) {
        integrityErrors.push(`Invalid capture_manifest.json: pages[${i}] must be a non-null object`)
      }
    }
  }

  if (!Array.isArray(manifest.artifacts)) {
    integrityErrors.push('Invalid capture_manifest.json: "artifacts" must be an array')
  } else {
    if (requireScreenshots && manifest.artifacts.length === 0) {
      integrityErrors.push(
        'Bundle contains zero screenshot artifacts while requireScreenshots !== false',
      )
    }
    for (const artifact of manifest.artifacts) {
      if (
        !artifact ||
        typeof artifact !== 'object' ||
        typeof artifact.rel_path !== 'string' ||
        !artifact.rel_path ||
        isAbsolute(artifact.rel_path) ||
        artifact.rel_path.includes('\0')
      ) {
        integrityErrors.push(
          `Invalid artifact entry: illegal rel_path "${String((artifact as { rel_path?: unknown } | null)?.rel_path ?? '')}"`,
        )
        continue
      }
      const absArtifactPath = resolve(absBundleDir, artifact.rel_path)
      if (isOutsideDirectory(absBundleDir, absArtifactPath)) {
        integrityErrors.push(`Artifact path escapes bundle directory: ${artifact.rel_path}`)
        continue
      }
      let st
      try {
        st = lstatSync(absArtifactPath)
      } catch {
        integrityErrors.push(`Missing screenshot artifact file: ${artifact.rel_path}`)
        continue
      }
      if (st.isSymbolicLink()) {
        integrityErrors.push(`Symlink screenshot artifact is forbidden: ${artifact.rel_path}`)
        continue
      }
      if (!st.isFile()) {
        integrityErrors.push(`Non-regular screenshot artifact is forbidden: ${artifact.rel_path}`)
        continue
      }
      if (st.size > MAX_ARTIFACT_BYTES) {
        integrityErrors.push(
          `Screenshot artifact exceeds max size (${st.size} bytes > ${MAX_ARTIFACT_BYTES}): ${artifact.rel_path}`,
        )
        continue
      }
      let realArtifactPath: string
      try {
        realArtifactPath = realpathSync(absArtifactPath)
      } catch {
        integrityErrors.push(`Failed to resolve real path for screenshot artifact: ${artifact.rel_path}`)
        continue
      }
      if (isOutsideDirectory(realBundleDir, realArtifactPath)) {
        integrityErrors.push(`Artifact path escapes bundle directory: ${artifact.rel_path}`)
        continue
      }
      const { sha256, bytes } = computeSha256AndBytes(realArtifactPath)
      if (sha256 !== artifact.sha256) {
        integrityErrors.push(
          `SHA-256 integrity mismatch for ${artifact.rel_path}: expected ${artifact.sha256}, actual ${sha256}`,
        )
      } else if (typeof artifact.bytes === 'number' && bytes !== artifact.bytes) {
        integrityErrors.push(
          `Byte length mismatch for ${artifact.rel_path}: expected ${artifact.bytes}, actual ${bytes}`,
        )
      }
    }
  }

  if (integrityErrors.length > 0) {
    return persistResult({
      bundle_id: bundleId,
      verdict: 'inconclusive',
      verification_status: 'unverified',
      reason_code: 'BUNDLE_INTEGRITY_UNVERIFIED',
      integrity_verified: false,
      integrity_errors: integrityErrors,
      cls_threshold: clsThreshold,
      visual_layout_checks: [],
      failures: [...integrityErrors],
    })
  }

  const pages = manifest.pages as CaptureManifestPageRecord[]
  const visualLayoutChecks: VisualLayoutCheckFinding[] = []
  const failures: string[] = []
  const unverifiedStops: string[] = []

  for (const page of pages) {
    if (page.status === null || page.status >= 400) {
      failures.push(`[${page.path}] HTTP status error: ${page.status ?? 'null'}`)
    }

    if (typeof page.cls_score === 'number' && page.cls_score > clsThreshold) {
      failures.push(
        `[${page.path}] CLS score ${page.cls_score} exceeds threshold ${clsThreshold}`,
      )
    }

    for (const err of page.console_errors ?? []) {
      failures.push(`[${page.path}] Console error: ${err}`)
    }

    for (const err of page.page_errors ?? []) {
      failures.push(`[${page.path}] Page error: ${err}`)
    }

    for (const violation of page.csp_violations ?? []) {
      failures.push(`[${page.path}] CSP violation: ${violation}`)
    }

    for (const req of page.failed_requests ?? []) {
      failures.push(
        `[${page.path}] Failed request: ${req.method ?? 'GET'} ${req.url} (status ${req.status})`,
      )
    }

    if (page.empty_hero_probe?.dead_click === true) {
      failures.push(
        `[${page.path}] Empty hero submit probe detected dead click on ${page.empty_hero_probe.cta_selector ?? 'primary CTA'}`,
      )
    }

    if (Array.isArray(page.hidden_override_selectors) && page.hidden_override_selectors.length > 0) {
      failures.push(
        `[${page.path}] Hidden override selectors detected (${page.hidden_override_selectors.length}): ${page.hidden_override_selectors.join(', ')}`,
      )
    }

    const snapshots: Array<VisualLayoutDomSnapshot | undefined> = [
      page.desktop_snapshot,
      page.compact_desktop_snapshot,
      page.mobile_snapshot,
    ]
    for (const snap of snapshots) {
      if (!snap) continue
      const evalRes = evaluateVisualLayoutSnapshot(snap)
      visualLayoutChecks.push(...attachRoutePathToChecks(evalRes.checks, page.path))
      for (const failMsg of evalRes.failures) {
        failures.push(`[${page.path}] ${failMsg}`)
      }
    }

    if (page.zero_js_snapshot) {
      const zeroJsFinding = evaluateZeroJsSnapshot(page.zero_js_snapshot)
      visualLayoutChecks.push(...attachRoutePathToChecks([zeroJsFinding], page.path))
      if (!zeroJsFinding.passed && zeroJsFinding.severity === 'error') {
        failures.push(`[${page.path}] ${zeroJsFinding.message}`)
      }
    }

    if (page.four_state_probe) {
      for (const slop of page.four_state_probe.slop_microcopy_findings ?? []) {
        failures.push(
          `[${page.path}] Slop microcopy "${slop.raw_text}" matched banned template label "${slop.matched_term}"`,
        )
      }
      if (
        page.four_state_probe.verification_status === 'failed' ||
        (page.four_state_probe.interaction_executed &&
          page.four_state_probe.false_ready_detected)
      ) {
        const reasonDetail = page.four_state_probe.skipped_reason
          ? ` (${page.four_state_probe.skipped_reason})`
          : ''
        failures.push(
          `[${page.path}] 4-state interaction probe failed${reasonDetail}`,
        )
      } else if (page.four_state_probe.skipped_reason === 'PROD_GUARD_STOPPED') {
        unverifiedStops.push(
          `[${page.path}] 4-state interaction probe stopped by production guard (PROD_GUARD_STOPPED)`,
        )
      }
    }
  }

  if (Array.isArray(manifest.non_browser_failures)) {
    for (const failureMsg of manifest.non_browser_failures) {
      if (typeof failureMsg === 'string' && failureMsg.trim()) {
        failures.push(failureMsg.trim())
      }
    }
  }

  if (Array.isArray(manifest.prod_guard_stops)) {
    for (const stop of manifest.prod_guard_stops) {
      if (stop && typeof stop === 'object') {
        const id = typeof stop.id === 'string' && stop.id.trim() ? stop.id.trim() : 'unknown'
        const detail =
          typeof stop.detail === 'string' && stop.detail.trim()
            ? stop.detail.trim()
            : 'PROD_GUARD_STOPPED'
        unverifiedStops.push(`[${id}] ${detail}`)
      }
    }
  }

  const crossHeaderFinding = evaluateCrossRouteHeaderAlignment(
    pages.map((p) => ({
      path: p.path,
      header_geometry: p.desktop_snapshot?.headerGeometry ?? null,
    })),
  )
  if (crossHeaderFinding) {
    visualLayoutChecks.push(crossHeaderFinding)
    if (!crossHeaderFinding.passed && crossHeaderFinding.severity === 'error') {
      failures.push(crossHeaderFinding.message)
    }
  }

  const crossShellFinding = evaluateCrossRouteShellAlignment(
    pages.map((p) => ({
      path: p.path,
      shell_geometry: p.desktop_snapshot?.shellGeometry ?? null,
    })),
  )
  if (crossShellFinding) {
    visualLayoutChecks.push(crossShellFinding)
    if (!crossShellFinding.passed && crossShellFinding.severity === 'error') {
      failures.push(crossShellFinding.message)
    }
  }

  if (failures.length > 0) {
    return persistResult({
      bundle_id: bundleId,
      verdict: 'failed',
      verification_status: 'failed',
      reason_code: 'EVALUATION_GATES_FAILED',
      integrity_verified: true,
      integrity_errors: [],
      ...(unverifiedStops.length > 0 ? { unverified_reasons: unverifiedStops } : {}),
      cls_threshold: clsThreshold,
      visual_layout_checks: visualLayoutChecks,
      failures,
    })
  }

  if (unverifiedStops.length > 0) {
    return persistResult({
      bundle_id: bundleId,
      verdict: 'inconclusive',
      verification_status: 'unverified',
      reason_code: 'PROD_GUARD_STOPPED',
      integrity_verified: true,
      integrity_errors: [],
      unverified_reasons: unverifiedStops,
      cls_threshold: clsThreshold,
      visual_layout_checks: visualLayoutChecks,
      failures: [],
    })
  }

  return persistResult({
    bundle_id: bundleId,
    verdict: 'passed',
    verification_status: 'passed',
    reason_code: 'EVALUATION_PASSED',
    integrity_verified: true,
    integrity_errors: [],
    cls_threshold: clsThreshold,
    visual_layout_checks: visualLayoutChecks,
    failures: [],
  })
}

/**
 * Compares two offline evaluations produced against the exact same immutable evidence bundle.
 * Rejects cross-bundle comparisons to prevent confounding rule/evaluator deltas with target site changes.
 */
export function compareBundleEvaluations(
  baseline: BundleEvaluationResult,
  candidate: BundleEvaluationResult,
): BundleEvaluationComparison {
  if (!baseline.bundle_id || !candidate.bundle_id || baseline.bundle_id !== candidate.bundle_id) {
    throw new Error(
      `Cross-bundle evaluation comparison forbidden: baseline bundle_id "${baseline.bundle_id}" !== candidate bundle_id "${candidate.bundle_id}".`,
    )
  }

  const baseFailures = new Set(baseline.failures)
  const candFailures = new Set(candidate.failures)
  const resolvedFailures = baseline.failures.filter((f) => !candFailures.has(f))
  const newFailures = candidate.failures.filter((f) => !baseFailures.has(f))
  const verdictChanged = baseline.verdict !== candidate.verdict

  let outcome: BundleComparisonOutcome
  if (
    baseline.verdict === 'inconclusive' ||
    candidate.verdict === 'inconclusive' ||
    !baseline.integrity_verified ||
    !candidate.integrity_verified
  ) {
    outcome = 'inconclusive'
  } else if (baseline.verdict === 'failed' && candidate.verdict === 'passed') {
    outcome = 'improved'
  } else if (baseline.verdict === 'passed' && candidate.verdict === 'failed') {
    outcome = 'regressed'
  } else if (baseline.verdict === 'passed' && candidate.verdict === 'passed') {
    outcome = 'unchanged'
  } else {
    if (resolvedFailures.length === 0 && newFailures.length === 0) {
      outcome = 'unchanged'
    } else if (resolvedFailures.length > 0 && newFailures.length === 0) {
      outcome = 'improved'
    } else if (newFailures.length > 0 && resolvedFailures.length === 0) {
      outcome = 'regressed'
    } else if (candidate.failures.length < baseline.failures.length) {
      outcome = 'improved'
    } else if (candidate.failures.length > baseline.failures.length) {
      outcome = 'regressed'
    } else {
      outcome = 'unchanged'
    }
  }

  return {
    bundle_id: baseline.bundle_id,
    baseline_evaluation_id: baseline.evaluation_id,
    candidate_evaluation_id: candidate.evaluation_id,
    verdict_changed: verdictChanged,
    baseline_verdict: baseline.verdict,
    candidate_verdict: candidate.verdict,
    resolved_failures: resolvedFailures,
    new_failures: newFailures,
    outcome,
  }
}

/**
 * Validates an 8-Dimension Visual + UX blind critique receipt against a sealed `CaptureManifestV1`:
 * 1. Blocks author self-review (`AUTHOR_SELF_REVIEW_FORBIDDEN`) when reviewer session/agent matches author.
 * 2. Requires all 8 canonical dimensions with integer scores in `1..5`.
 * 3. Requires every dimension to cite a real `artifact_ref` (`rel_path` or `sha256` in `manifest.artifacts`)
 *    and `>= 12` chars of concrete visual observation (`NUMERIC_SCORE_WITHOUT_EVIDENCE`).
 * 4. Fails release (`passed: false`) with P1 UI/UX blockers whenever any dimension scores `< 4`.
 */
export function validateBlindCritiqueReceipt(
  receipt: BlindCritiqueReceipt,
  manifest: CaptureManifestV1,
  opts?: ValidateBlindCritiqueOptions,
): BlindCritiqueValidationResult {
  const authorSession = opts?.authorSessionId?.trim()
  const reviewerSession =
    typeof receipt?.reviewer_session_id === 'string' ? receipt.reviewer_session_id.trim() : ''
  if (authorSession) {
    if (!reviewerSession) {
      return {
        passed: false,
        valid: false,
        reason_code: 'AUTHOR_SELF_REVIEW_FORBIDDEN',
        errors: [
          'Missing reviewer_session_id while authorSessionId is enforced; independent blind review identity is required.',
        ],
        missing_dimensions: [],
        unverified_dimensions: [],
        failing_dimensions: [],
        average_score: null,
        p1_blocking_findings: [],
      }
    }
    if (authorSession.toLowerCase() === reviewerSession.toLowerCase()) {
      return {
        passed: false,
        valid: false,
        reason_code: 'AUTHOR_SELF_REVIEW_FORBIDDEN',
        errors: [
          `Reviewer session "${reviewerSession}" matches authorSessionId; independent blind review is required.`,
        ],
        missing_dimensions: [],
        unverified_dimensions: [],
        failing_dimensions: [],
        average_score: null,
        p1_blocking_findings: [],
      }
    }
  }

  const authorAgent = opts?.authorAgentId?.trim()
  const reviewerAgent =
    typeof receipt?.reviewer_agent_id === 'string' ? receipt.reviewer_agent_id.trim() : ''
  if (authorAgent) {
    if (!reviewerAgent) {
      return {
        passed: false,
        valid: false,
        reason_code: 'AUTHOR_SELF_REVIEW_FORBIDDEN',
        errors: [
          'Missing reviewer_agent_id while authorAgentId is enforced; independent blind review identity is required.',
        ],
        missing_dimensions: [],
        unverified_dimensions: [],
        failing_dimensions: [],
        average_score: null,
        p1_blocking_findings: [],
      }
    }
    if (authorAgent.toLowerCase() === reviewerAgent.toLowerCase()) {
      return {
        passed: false,
        valid: false,
        reason_code: 'AUTHOR_SELF_REVIEW_FORBIDDEN',
        errors: [
          `Reviewer agent "${reviewerAgent}" matches authorAgentId; independent blind review is required.`,
        ],
        missing_dimensions: [],
        unverified_dimensions: [],
        failing_dimensions: [],
        average_score: null,
        p1_blocking_findings: [],
      }
    }
  }

  if (!receipt || typeof receipt !== 'object' || receipt.bundle_id !== manifest.bundle_id) {
    return {
      passed: false,
      valid: false,
      reason_code: 'BUNDLE_ID_MISMATCH',
      errors: [
        `Receipt bundle_id "${String(receipt?.bundle_id ?? '')}" does not match manifest bundle_id "${manifest.bundle_id}".`,
      ],
      missing_dimensions: [],
      unverified_dimensions: [],
      failing_dimensions: [],
      average_score: null,
      p1_blocking_findings: [],
    }
  }

  if (!Array.isArray(receipt.dimensions)) {
    return {
      passed: false,
      valid: false,
      reason_code: 'INCOMPLETE_DIMENSIONS',
      errors: ['Receipt "dimensions" must be a non-empty array covering all 8 required dimensions.'],
      missing_dimensions: [...REQUIRED_BLIND_CRITIQUE_DIMENSIONS],
      unverified_dimensions: [],
      failing_dimensions: [],
      average_score: null,
      p1_blocking_findings: [],
    }
  }

  const entriesByDim = new Map<string, BlindCritiqueDimensionScoreInput>()
  const duplicateDimensions = new Set<string>()
  for (const entry of receipt.dimensions) {
    if (!entry || typeof entry !== 'object' || typeof entry.dimension_id !== 'string') continue
    if (entriesByDim.has(entry.dimension_id)) {
      duplicateDimensions.add(entry.dimension_id)
    } else {
      entriesByDim.set(entry.dimension_id, entry)
    }
  }

  if (duplicateDimensions.size > 0) {
    return {
      passed: false,
      valid: false,
      reason_code: 'INVALID_DIMENSION_SCORE',
      errors: Array.from(duplicateDimensions).map(
        (dimId) => `Duplicate dimension_id "${dimId}" is not allowed.`,
      ),
      missing_dimensions: [],
      unverified_dimensions: [],
      failing_dimensions: [],
      average_score: null,
      p1_blocking_findings: [],
    }
  }

  const missingDimensions: string[] = []
  for (const reqDim of REQUIRED_BLIND_CRITIQUE_DIMENSIONS) {
    if (!entriesByDim.has(reqDim)) {
      missingDimensions.push(reqDim)
    }
  }

  if (missingDimensions.length > 0) {
    return {
      passed: false,
      valid: false,
      reason_code: 'INCOMPLETE_DIMENSIONS',
      errors: [`Missing required 8-Dim critique dimension(s): ${missingDimensions.join(', ')}`],
      missing_dimensions: missingDimensions,
      unverified_dimensions: [],
      failing_dimensions: [],
      average_score: null,
      p1_blocking_findings: [],
    }
  }

  const validArtifactRefs = new Set<string>()
  for (const art of manifest.artifacts) {
    if (art.rel_path) validArtifactRefs.add(art.rel_path)
    if (art.sha256) validArtifactRefs.add(art.sha256)
  }

  const invalidScoreErrors: string[] = []
  const evidenceErrors: string[] = []
  const unverifiedDimensions: string[] = []
  const failingDimensions: string[] = []
  const p1BlockingFindings: BlindCritiqueBlockingFinding[] = []
  let totalScore = 0

  for (const reqDim of REQUIRED_BLIND_CRITIQUE_DIMENSIONS) {
    const entry = entriesByDim.get(reqDim)!
    if (!Number.isInteger(entry.score) || entry.score < 1 || entry.score > 5) {
      invalidScoreErrors.push(
        `Dimension "${reqDim}" has invalid score "${String(entry.score)}" (expected integer 1..5).`,
      )
      continue
    }
    totalScore += entry.score

    const artRef = typeof entry.artifact_ref === 'string' ? entry.artifact_ref.trim() : ''
    const obs = typeof entry.observed_evidence === 'string' ? entry.observed_evidence.trim() : ''
    if (!artRef || !validArtifactRefs.has(artRef)) {
      unverifiedDimensions.push(reqDim)
      evidenceErrors.push(
        `Dimension "${reqDim}" is missing a valid artifact_ref matching manifest.artifacts (got "${artRef || '(empty)'}").`,
      )
      continue
    }
    if (obs.length < MIN_OBSERVED_EVIDENCE_CHARS) {
      unverifiedDimensions.push(reqDim)
      evidenceErrors.push(
        `Dimension "${reqDim}" observed_evidence is too short (${obs.length} chars < ${MIN_OBSERVED_EVIDENCE_CHARS} minimum).`,
      )
      continue
    }

    if (entry.score < MIN_PASSING_DIMENSION_SCORE) {
      failingDimensions.push(reqDim)
      p1BlockingFindings.push({
        code: 'UI_CRAFT_BLIND_CRITIQUE_P1',
        severity: 'P1',
        dimension_id: reqDim,
        score: entry.score,
        artifact_ref: artRef,
        observed_evidence: obs,
        message: `[8-Dim Blind Critique] ${reqDim} scored ${entry.score}/5 (< ${MIN_PASSING_DIMENSION_SCORE}/5) on ${artRef}: ${obs}`,
      })
    }
  }

  if (invalidScoreErrors.length > 0) {
    return {
      passed: false,
      valid: false,
      reason_code: 'INVALID_DIMENSION_SCORE',
      errors: invalidScoreErrors,
      missing_dimensions: [],
      unverified_dimensions: unverifiedDimensions,
      failing_dimensions: failingDimensions,
      average_score: null,
      p1_blocking_findings: [],
    }
  }

  if (evidenceErrors.length > 0) {
    return {
      passed: false,
      valid: false,
      reason_code: 'NUMERIC_SCORE_WITHOUT_EVIDENCE',
      errors: evidenceErrors,
      missing_dimensions: [],
      unverified_dimensions: unverifiedDimensions,
      failing_dimensions: failingDimensions,
      average_score: null,
      p1_blocking_findings: [],
    }
  }

  const averageScore = Number(
    (totalScore / REQUIRED_BLIND_CRITIQUE_DIMENSIONS.length).toFixed(2),
  )

  if (failingDimensions.length > 0) {
    return {
      passed: false,
      valid: true,
      reason_code: 'DIMENSION_SCORE_BELOW_THRESHOLD',
      errors: p1BlockingFindings.map((f) => f.message),
      missing_dimensions: [],
      unverified_dimensions: [],
      failing_dimensions: failingDimensions,
      average_score: averageScore,
      p1_blocking_findings: p1BlockingFindings,
    }
  }

  return {
    passed: true,
    valid: true,
    reason_code: 'BLIND_CRITIQUE_PASSED',
    errors: [],
    missing_dimensions: [],
    unverified_dimensions: [],
    failing_dimensions: [],
    average_score: averageScore,
    p1_blocking_findings: [],
  }
}
