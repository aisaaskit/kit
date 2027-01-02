import { createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { ReleaseRecordSchema, type ReleaseRecord, type TargetEnv } from '@aisaaskit/contracts'
import { writeFileAtomicSecure } from '../../../core/atomic-fs.js'
import {
  getGitBehindOriginCount,
  getGitHeadSha,
  isGitClean,
  listDirtyGitFiles,
} from '../../../core/git.js'
import { parseYaml } from '../../../core/yaml.js'
import type { DeployTopologyWorker } from './types.js'

export function readJsonFileSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

export function formatDirtyFilesHint(dirtyFiles: readonly string[]): string {
  if (dirtyFiles.length === 0) {
    return 'Git working tree has uncommitted changes (commit or stash before planning)'
  }
  return `Uncommitted changes in: ${dirtyFiles.join(', ')} (commit or stash before planning)`
}

export function getGitLineage(dir: string): {
  is_git_repo: boolean
  commit_sha: string
  clean_head: boolean
  dirty_files: string[]
  behind_origin_count: number | null
} {
  const head = getGitHeadSha(dir)
  if (!head) {
    return {
      is_git_repo: false,
      commit_sha: '0000000',
      clean_head: false,
      dirty_files: [],
      behind_origin_count: null,
    }
  }
  const cleanHead = isGitClean(dir, { ignoreAisaasMetadata: true })
  const dirtyFiles = cleanHead
    ? []
    : listDirtyGitFiles(dir, { ignoreAisaasMetadata: true, limit: 10 })
  const behind = getGitBehindOriginCount(dir)
  return {
    is_git_repo: true,
    commit_sha: head,
    clean_head: cleanHead,
    dirty_files: dirtyFiles,
    behind_origin_count: behind,
  }
}

export function loadLocalReleases(projectDir: string): ReleaseRecord[] {
  const candidates = [
    resolve(projectDir, '.aisaas', 'releases.json'),
    resolve(projectDir, '.aisaas', 'state', 'releases.json'),
  ]
  const seen = new Map<string, ReleaseRecord>()
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { releases?: unknown }).releases)
          ? (parsed as { releases: unknown[] }).releases
          : []
      for (const item of list) {
        const res = ReleaseRecordSchema.safeParse(item)
        if (res.success && !seen.has(res.data.release_id)) {
          seen.set(res.data.release_id, res.data)
        }
      }
    } catch {
      // Ignore malformed file
    }
  }
  return Array.from(seen.values()).sort((a, b) => Date.parse(a.deployed_at) - Date.parse(b.deployed_at))
}

export function readConfiguredProjectMeta(
  projectDir: string,
  env: TargetEnv,
): { projectId: string | null; domain: string | null } {
  const cfgPath = resolve(projectDir, 'aisaas.config.ts')
  if (!existsSync(cfgPath)) return { projectId: null, domain: null }
  const content = readFileSync(cfgPath, 'utf8')
  const projectId = content.match(/projectId\s*:\s*['"]([^'"]+)['"]/)?.[1] ?? null
  const domain = content.match(new RegExp(`${env}\\s*:\\s*['"](https?://[^'"]+)['"]`))?.[1] ?? null
  return { projectId, domain }
}

export function shipProviderMessage(operationId: string): string {
  return `aisaas-ship:${operationId}`
}

const SENSITIVE_URL_QUERY_KEY_RE =
  /^(?:.*(?:token|secret|password|passwd|pwd|auth|api[-_]?key|sig|signature|credential|jwt|bearer|session[-_]?id)|key)$/i

export function sanitizeUrlForState(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const u = new URL(trimmed)
    u.username = ''
    u.password = ''
    for (const key of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_URL_QUERY_KEY_RE.test(key)) {
        u.searchParams.delete(key)
      }
    }
    let hash = u.hash
    if (hash && /(?:token|secret|password|passwd|pwd|auth|api[-_]?key|sig|key)=/i.test(hash)) {
      hash = ''
    }
    const search = u.searchParams.toString()
    const path = u.pathname === '/' && !search && !hash && !trimmed.endsWith('/') ? '' : u.pathname
    return `${u.protocol}//${u.host}${path}${search ? `?${search}` : ''}${hash}`
  } catch {
    return redactShipText(trimmed, [])
  }
}

const FORBIDDEN_SELF_SIGNED_APPROVAL_PREFIXES = ['patrol-host-deploy:'] as const
const FORBIDDEN_PLACEHOLDER_APPROVAL_TOKENS = new Set([
  'null',
  'none',
  'true',
  'false',
  'yes',
  'undefined',
  'placeholder',
  'changeme',
  'password',
  'password123',
  'admin123',
  'qwertyui',
  'qwerty123',
  'testtest',
  'approval',
  'approved',
])

function isSequentialCharRun(s: string, wrapMod10 = false): boolean {
  if (s.length < 2) return false
  let allAsc = true
  let allDesc = true
  for (let i = 1; i < s.length; i++) {
    const prev = s.charCodeAt(i - 1)
    const curr = s.charCodeAt(i)
    if (wrapMod10) {
      const prevDigit = prev - 48
      const currDigit = curr - 48
      if ((prevDigit + 1) % 10 !== currDigit) allAsc = false
      if ((prevDigit + 9) % 10 !== currDigit) allDesc = false
    } else {
      if (curr - prev !== 1) allAsc = false
      if (curr - prev !== -1) allDesc = false
    }
    if (!allAsc && !allDesc) return false
  }
  return allAsc || allDesc
}

function detectLowEntropyApprovalToken(trimmed: string): string | null {
  const lowered = trimmed.toLowerCase()
  const stripped = lowered.replace(/[-_]/g, '')
  if (new Set(lowered).size <= 1 || (stripped.length > 0 && new Set(stripped).size <= 1)) {
    return 'Production approval token must not consist of identical repeated characters.'
  }
  if (/^\d+$/.test(trimmed) && isSequentialCharRun(trimmed, true)) {
    return 'Production approval token must not be a sequential numeric run.'
  }
  if (/^[a-z]+$/.test(lowered) && isSequentialCharRun(lowered, false)) {
    return 'Production approval token must not be a sequential alphabetic run.'
  }
  if (/^(.{1,2})\1{3,}$/.test(lowered)) {
    return 'Production approval token has insufficient entropy (trivial repeated pattern).'
  }
  return null
}

export type ProductionApprovalValidation =
  | { ok: true; token: string }
  | {
      ok: false
      reason: 'missing' | 'too_short' | 'forged_prefix' | 'placeholder' | 'low_entropy'
      detail: string
    }

export function validateProductionApprovalToken(
  rawToken: string | undefined | null,
): ProductionApprovalValidation {
  const trimmed = typeof rawToken === 'string' ? rawToken.trim() : ''
  if (trimmed.length === 0) {
    return {
      ok: false,
      reason: 'missing',
      detail:
        'Production deployment requires explicit auditable approval (--approval-token or AISAAS_DEPLOY_APPROVAL_TOKEN). Flag --yes alone does not grant production authorization.',
    }
  }
  const lowered = trimmed.toLowerCase()
  for (const prefix of FORBIDDEN_SELF_SIGNED_APPROVAL_PREFIXES) {
    if (lowered.startsWith(prefix)) {
      return {
        ok: false,
        reason: 'forged_prefix',
        detail: `Unauthorized self-signed approval token prefix "${prefix}*" is rejected for production deployment. Supply a Console/human-issued A4 approval token.`,
      }
    }
  }
  if (FORBIDDEN_PLACEHOLDER_APPROVAL_TOKENS.has(lowered)) {
    return {
      ok: false,
      reason: 'placeholder',
      detail: 'Placeholder approval token value is not a valid production authorization token.',
    }
  }
  if (trimmed.length < 8) {
    return {
      ok: false,
      reason: 'too_short',
      detail: `Production approval token must be at least 8 non-whitespace characters (received ${trimmed.length}).`,
    }
  }
  const lowEntropyDetail = detectLowEntropyApprovalToken(trimmed)
  if (lowEntropyDetail) {
    return {
      ok: false,
      reason: 'low_entropy',
      detail: lowEntropyDetail,
    }
  }
  return { ok: true, token: trimmed }
}

const PROTECTED_CONTROLLED_DEPLOY_PROJECTS = new Set(['_platform', '_console'])
const HOST_2PC_SIGNATURE_MAX_SKEW_MS = 10 * 60 * 1000
const MIN_HOST_2PC_KEY_BYTES = 16

/**
 * Resolves the trusted OS-level home directory for the current process user,
 * ignoring caller-controlled `process.env.HOME` overrides on POSIX hosts.
 */
export function resolveDefaultHost2pcKeyFilePath(): string {
  let realHome = ''
  try {
    realHome = userInfo().homedir?.trim() || ''
  } catch {
    realHome = ''
  }
  if (!realHome) {
    realHome = homedir()
  }
  return join(realHome, '.config', 'aisaas', 'host-2pc.key')
}

/**
 * Reads the Host 2PC HMAC signing secret exclusively from a trusted host-local key file.
 * NEVER reads caller-controllable process.env variables (such as AISAAS_APPROVAL_SIGNING_SECRET),
 * preventing a prompt-injected child process from self-signing production deploy approvals.
 */
export function resolveHost2pcSigningSecret(opts?: { hostKeyFilePath?: string }): string | null {
  const keyPath = opts?.hostKeyFilePath?.trim() || resolveDefaultHost2pcKeyFilePath()
  if (!keyPath || !existsSync(keyPath)) return null
  try {
    const lst = lstatSync(keyPath)
    if (!lst.isFile() || lst.isSymbolicLink()) return null
    const raw = readFileSync(keyPath, 'utf8').trim()
    if (raw.length < MIN_HOST_2PC_KEY_BYTES) return null
    return raw
  } catch {
    return null
  }
}

export function signControlledHost2pcProductionContext(
  input: {
    autonomy: 'A3'
    projectId: string
    ticketId: string
    leaseId: string
    lockKey: string
    fencingToken: number
    issuedAtMs?: number
  },
  secret: string,
): { signature: string; issuedAt: string } {
  const issuedAt = String(Math.floor(input.issuedAtMs ?? Date.now()))
  const payload = [
    'v1',
    input.autonomy,
    input.projectId.trim(),
    input.ticketId.trim(),
    input.leaseId.trim(),
    input.lockKey.trim(),
    String(input.fencingToken),
    issuedAt,
  ].join('|')
  const signature = createHmac('sha256', secret).update(payload, 'utf8').digest('hex')
  return { signature, issuedAt }
}

export type ControlledHost2pcProductionContextValidation =
  | {
      ok: true
      autonomy: 'A3'
      projectId: string
      ticketId: string
      leaseId: string
      lockKey: string
      fencingToken: number
    }
  | {
      ok: false
      reason: string
    }

/**
 * Validates whether a production deploy push is running inside the Patrol Daemon's
 * controlled Host 2PC runner for an explicitly authorized A3 non-protected site,
 * holding an active Console cloud deploy lock AND a valid HMAC-SHA256 host approval
 * signature (or valid explicit `AISAAS_DEPLOY_APPROVAL_TOKEN`).
 *
 * Protected projects (`_console`, `_platform`, `_*`), A1/A2/A4 levels, read-only execution mode,
 * unsigned/forged env contexts, or missing/mismatched deploy locks are ALWAYS rejected.
 */
export function validateControlledHost2pcProductionContext(
  envVars: NodeJS.ProcessEnv,
  target: {
    env: TargetEnv
    projectId?: string | null
    nowMs?: number
    hostKeyFilePath?: string
  },
): ControlledHost2pcProductionContextValidation {
  if (target.env !== 'production') {
    return { ok: false, reason: 'not_production_env' }
  }
  if (envVars.AISAAS_HOST_2PC_CONTROLLED_DEPLOY !== '1') {
    return { ok: false, reason: 'not_controlled_host_2pc' }
  }
  if (envVars.AISAAS_EXECUTION_MODE === 'read_only') {
    return { ok: false, reason: 'read_only_execution_mode_forbidden' }
  }
  const autonomy = (envVars.AISAAS_HOST_2PC_AUTONOMY ?? '').trim().toUpperCase()
  if (autonomy !== 'A3') {
    return { ok: false, reason: `unsupported_autonomy_level:${autonomy || 'missing'}` }
  }
  const ctxProjectId = (envVars.AISAAS_HOST_2PC_PROJECT_ID ?? '').trim()
  const expectedProjectId = (target.projectId ?? '').trim()
  if (
    !ctxProjectId ||
    ctxProjectId.startsWith('_') ||
    PROTECTED_CONTROLLED_DEPLOY_PROJECTS.has(ctxProjectId)
  ) {
    return { ok: false, reason: `protected_or_missing_project:${ctxProjectId || 'missing'}` }
  }
  if (
    !expectedProjectId ||
    expectedProjectId.startsWith('_') ||
    PROTECTED_CONTROLLED_DEPLOY_PROJECTS.has(expectedProjectId)
  ) {
    return { ok: false, reason: `protected_or_missing_target_project:${expectedProjectId || 'missing'}` }
  }
  if (ctxProjectId !== expectedProjectId) {
    return { ok: false, reason: `project_mismatch:${ctxProjectId}!=${expectedProjectId}` }
  }
  const lockKey = (envVars.AISAAS_DEPLOY_LOCK_KEY ?? '').trim()
  const expectedLockKey = `deploy:${expectedProjectId}:production`
  if (lockKey !== expectedLockKey) {
    return { ok: false, reason: `deploy_lock_key_mismatch:${lockKey || 'missing'}` }
  }
  const fencingToken = Number(envVars.AISAAS_DEPLOY_LOCK_FENCING_TOKEN ?? '')
  if (!Number.isFinite(fencingToken) || fencingToken <= 0) {
    return { ok: false, reason: 'invalid_fencing_token' }
  }
  const leaseId = (envVars.AISAAS_HOST_2PC_LEASE_ID ?? '').trim()
  if (leaseId.length < 4) {
    return { ok: false, reason: 'missing_deploy_lease_id' }
  }
  const ticketId = (envVars.AISAAS_HOST_2PC_TICKET_ID ?? '').trim()
  if (!ticketId) {
    return { ok: false, reason: 'missing_ticket_id' }
  }

  // Cryptographic anti-forgery verification: either a valid explicit production approval token
  // OR a fresh HMAC-SHA256 signature minted by the trusted Patrol host process.
  const explicitApproval = validateProductionApprovalToken(envVars.AISAAS_DEPLOY_APPROVAL_TOKEN)
  if (!explicitApproval.ok) {
    const providedSig = (envVars.AISAAS_HOST_2PC_SIGNATURE ?? '').trim().toLowerCase()
    const issuedAtRaw = (envVars.AISAAS_HOST_2PC_ISSUED_AT ?? '').trim()
    if (!providedSig || !/^[0-9a-f]{64}$/.test(providedSig) || !/^\d+$/.test(issuedAtRaw)) {
      return { ok: false, reason: 'missing_or_malformed_host_2pc_signature' }
    }
    const issuedAtMs = Number(issuedAtRaw)
    const nowMs = target.nowMs ?? Date.now()
    if (!Number.isFinite(issuedAtMs) || Math.abs(nowMs - issuedAtMs) > HOST_2PC_SIGNATURE_MAX_SKEW_MS) {
      return { ok: false, reason: 'expired_host_2pc_signature' }
    }
    const signingSecret = resolveHost2pcSigningSecret({
      hostKeyFilePath: target.hostKeyFilePath,
    })
    if (!signingSecret) {
      return { ok: false, reason: 'missing_host_2pc_key_file' }
    }
    const expected = signControlledHost2pcProductionContext(
      {
        autonomy: 'A3',
        projectId: ctxProjectId,
        ticketId,
        leaseId,
        lockKey,
        fencingToken,
        issuedAtMs,
      },
      signingSecret,
    ).signature
    const sigBuf = Buffer.from(providedSig, 'hex')
    const expBuf = Buffer.from(expected, 'hex')
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, reason: 'invalid_host_2pc_signature' }
    }
  }

  return {
    ok: true,
    autonomy: 'A3',
    projectId: ctxProjectId,
    ticketId,
    leaseId,
    lockKey,
    fencingToken,
  }
}

export function extractUrlSecretValues(rawUrl: string | null | undefined): string[] {
  if (!rawUrl || typeof rawUrl !== 'string') return []
  const secrets: string[] = []
  try {
    const u = new URL(rawUrl.trim())
    if (u.password && u.password.length >= 4) secrets.push(u.password)
    if (u.username && u.password && u.username.length >= 4) secrets.push(u.username)
    for (const [k, v] of u.searchParams.entries()) {
      if (SENSITIVE_URL_QUERY_KEY_RE.test(k) && v.length >= 4) {
        secrets.push(v)
      }
    }
  } catch {
    // ignore non-URL values
  }
  return secrets
}

export function collectDefaultDeploySecrets(extra: readonly (string | undefined | null)[] = []): string[] {
  const candidates = [
    ...extra,
    process.env.CLOUDFLARE_API_TOKEN,
    process.env.AISAAS_DEPLOY_APPROVAL_TOKEN,
    process.env.AISAAS_CONSOLE_TOKEN,
    process.env.AISAAS_CONTROL_TOKEN,
    process.env.DASHBOARD_API_TOKEN,
  ]
  const unique = new Set<string>()
  for (const s of candidates) {
    if (typeof s === 'string' && s.length >= 4) {
      unique.add(s)
    }
  }
  return Array.from(unique)
}

export function redactShipText(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  out = out
    .replace(/\b(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(
      /\b(approval[-_]?token|access[-_]?token|refresh[-_]?token|id[-_]?token|x[-_]?api[-_]?key|api[-_]?key|client[-_]?secret|secret|password|passwd|authorization|token)(["']?\s*[:=]\s*["']?)(?!Bearer\b|Basic\b|\[REDACTED\])[^\s,'";&}]+/gi,
      '$1$2[REDACTED]',
    )
    .replace(/([?&](?:sig|signature|key|auth)=)[^&\s,'"]+/gi, '$1[REDACTED]')
  return out
}

export function sanitizeReleaseUrls(rel: ReleaseRecord): ReleaseRecord {
  if (!rel.deployed_url) return rel
  const clean = sanitizeUrlForState(rel.deployed_url)
  return clean ? { ...rel, deployed_url: clean } : { ...rel, deployed_url: undefined }
}

export function sanitizeVerificationForState(
  verification: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!verification || typeof verification !== 'object' || Array.isArray(verification)) return verification
  const out: Record<string, unknown> = { ...verification }
  for (const probeKey of ['health_check', 'homepage_check'] as const) {
    const probe = out[probeKey]
    if (probe && typeof probe === 'object' && !Array.isArray(probe)) {
      const p = { ...(probe as Record<string, unknown>) }
      if (typeof p.url === 'string') p.url = sanitizeUrlForState(p.url) ?? p.url
      out[probeKey] = p
    }
  }
  if (Array.isArray(out.asset_checks)) {
    out.asset_checks = out.asset_checks.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item
      const a = { ...(item as Record<string, unknown>) }
      if (typeof a.url === 'string') a.url = sanitizeUrlForState(a.url) ?? a.url
      return a
    })
  }
  if (out.latest_release && typeof out.latest_release === 'object' && !Array.isArray(out.latest_release)) {
    const lr = { ...(out.latest_release as Record<string, unknown>) }
    if (typeof lr.deployed_url === 'string') {
      lr.deployed_url = sanitizeUrlForState(lr.deployed_url) ?? lr.deployed_url
    }
    out.latest_release = lr
  }
  return out
}

export function appendLocalReleaseAtomic(projectDir: string, release: ReleaseRecord): void {
  const sanitizedRelease = sanitizeReleaseUrls(release)
  const releasesFile = resolve(projectDir, '.aisaas', 'state', 'releases.json')
  const existing = loadLocalReleases(projectDir)
  const dup = existing.some(
    (r) =>
      r.release_id === sanitizedRelease.release_id ||
      (sanitizedRelease.provider_version_id &&
        r.env === sanitizedRelease.env &&
        r.provider_version_id === sanitizedRelease.provider_version_id),
  )
  if (!dup) {
    existing.push(sanitizedRelease)
    writeFileAtomicSecure(releasesFile, JSON.stringify(existing, null, 2) + '\n', 0o600)
  }
}

export interface ProfileDeployTopologyResolution {
  source: string | null
  default_wrangler_config: string | null
  workers: DeployTopologyWorker[]
  missing_configs: string[]
  cycles: string[]
  duplicate_names: string[]
  unknown_dependencies: string[]
}

export function formatTopologyValidationError(
  topology: Pick<
    ProfileDeployTopologyResolution,
    'cycles' | 'duplicate_names' | 'unknown_dependencies'
  >,
): string | null {
  const parts: string[] = []
  if (topology.duplicate_names.length > 0) {
    parts.push(`duplicate worker name(s): ${topology.duplicate_names.join(', ')}`)
  }
  if (topology.unknown_dependencies.length > 0) {
    parts.push(`unknown depends_on target(s): ${topology.unknown_dependencies.join(', ')}`)
  }
  if (topology.cycles.length > 0) {
    parts.push(`dependency cycle(s): ${topology.cycles.join('; ')}`)
  }
  return parts.length > 0 ? parts.join('; ') : null
}

function normalizeRelConfigPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * Resolves multi-Worker deployment topology and custom `wrangler_config` paths from `.aisaas/profile.yaml`.
 * Supports:
 * - `deploy.workers: [{ name: web, wrangler_config: wrangler.web.jsonc }, { name: api, wrangler_config: worker/wrangler.jsonc }]`
 * - `deploy.topology` / `deploy_topology` / top-level `workers`
 * - `deploy.wrangler_config` (single-worker custom config path)
 * Preserves declared order (with optional numeric `order` and `depends_on` topological sorting).
 */
export function resolveProfileDeployTopology(projectDir: string): ProfileDeployTopologyResolution {
  const dir = resolve(projectDir)
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (!existsSync(profilePath)) {
    return {
      source: null,
      default_wrangler_config: null,
      workers: [],
      missing_configs: [],
      cycles: [],
      duplicate_names: [],
      unknown_dependencies: [],
    }
  }

  let profile: Record<string, unknown>
  try {
    profile = parseYaml(readFileSync(profilePath, 'utf8'))
  } catch {
    return {
      source: null,
      default_wrangler_config: null,
      workers: [],
      missing_configs: [],
      cycles: [],
      duplicate_names: [],
      unknown_dependencies: [],
    }
  }

  const deployBlock =
    profile.deploy && typeof profile.deploy === 'object' && !Array.isArray(profile.deploy)
      ? (profile.deploy as Record<string, unknown>)
      : null

  const rawDefaultConfig =
    (typeof deployBlock?.wrangler_config === 'string' && deployBlock.wrangler_config.trim()) ||
    (typeof profile.wrangler_config === 'string' && profile.wrangler_config.trim()) ||
    null

  const rawList: unknown[] = Array.isArray(deployBlock?.workers)
    ? deployBlock.workers
    : Array.isArray(deployBlock?.topology)
      ? deployBlock.topology
      : Array.isArray(profile.deploy_topology)
        ? profile.deploy_topology
        : Array.isArray(profile.workers)
          ? profile.workers
          : []

  const parsedEntries: Array<{
    name: string
    wrangler_config: string
    explicitOrder: number | null
    declIndex: number
    depends_on: string[]
  }> = []

  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const rawCfg =
      (typeof rec.wrangler_config === 'string' && rec.wrangler_config.trim()) ||
      (typeof rec.config === 'string' && rec.config.trim()) ||
      ''
    if (!rawCfg) continue
    const name =
      (typeof rec.name === 'string' && rec.name.trim()) ||
      (typeof rec.id === 'string' && rec.id.trim()) ||
      (typeof rec.role === 'string' && rec.role.trim()) ||
      `worker-${i + 1}`
    const explicitOrder =
      typeof rec.order === 'number' && Number.isFinite(rec.order) ? rec.order : null
    const deps = Array.isArray(rec.depends_on)
      ? rec.depends_on.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map((d) => d.trim())
      : typeof rec.depends_on === 'string' && rec.depends_on.trim()
        ? [rec.depends_on.trim()]
        : []
    parsedEntries.push({
      name,
      wrangler_config: normalizeRelConfigPath(rawCfg),
      explicitOrder,
      declIndex: i,
      depends_on: deps,
    })
  }

  // Validate duplicate names and unknown dependencies explicitly before topological sort
  const seenNames = new Set<string>()
  const duplicateNames: string[] = []
  for (const entry of parsedEntries) {
    if (seenNames.has(entry.name)) {
      if (!duplicateNames.includes(entry.name)) duplicateNames.push(entry.name)
    } else {
      seenNames.add(entry.name)
    }
  }

  const unknownDependencies: string[] = []
  for (const entry of parsedEntries) {
    for (const depName of entry.depends_on) {
      if (!seenNames.has(depName)) {
        const edge = `${entry.name} -> ${depName}`
        if (!unknownDependencies.includes(edge)) unknownDependencies.push(edge)
      }
    }
  }

  // Sort by explicit `order` (when provided) then declaration order, then apply stable topological pass for `depends_on`
  const baseSorted = [...parsedEntries].sort((a, b) => {
    const ao = a.explicitOrder ?? a.declIndex
    const bo = b.explicitOrder ?? b.declIndex
    if (ao !== bo) return ao - bo
    return a.declIndex - b.declIndex
  })

  const ordered: typeof baseSorted = []
  const byName = new Map<string, (typeof baseSorted)[number]>()
  for (const e of baseSorted) {
    if (!byName.has(e.name)) byName.set(e.name, e)
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const cycles: string[] = []
  const visit = (entry: (typeof baseSorted)[number], stack: string[]) => {
    if (visited.has(entry.name)) return
    if (visiting.has(entry.name)) {
      const startIdx = stack.indexOf(entry.name)
      const cyclePath = [
        ...(startIdx >= 0 ? stack.slice(startIdx) : [entry.name]),
        entry.name,
      ].join(' -> ')
      if (!cycles.includes(cyclePath)) cycles.push(cyclePath)
      return
    }
    visiting.add(entry.name)
    stack.push(entry.name)
    for (const depName of entry.depends_on) {
      const depEntry = byName.get(depName)
      if (depEntry) visit(depEntry, stack)
    }
    stack.pop()
    visiting.delete(entry.name)
    visited.add(entry.name)
    ordered.push(entry)
  }
  for (const entry of baseSorted) visit(entry, [])

  const workers: DeployTopologyWorker[] = ordered.map((e, idx) => ({
    name: e.name,
    wrangler_config: e.wrangler_config,
    order: idx + 1,
    role: idx === 0 ? 'primary' : 'secondary',
    ...(e.depends_on.length > 0 ? { depends_on: e.depends_on } : {}),
  }))

  const missingConfigs: string[] = []
  for (const w of workers) {
    if (!existsSync(resolve(dir, w.wrangler_config))) {
      missingConfigs.push(w.wrangler_config)
    }
  }
  const defaultCfg = rawDefaultConfig
    ? normalizeRelConfigPath(rawDefaultConfig)
    : workers[0]?.wrangler_config ?? null
  if (defaultCfg && !existsSync(resolve(dir, defaultCfg)) && !missingConfigs.includes(defaultCfg)) {
    missingConfigs.push(defaultCfg)
  }

  return {
    source: workers.length > 0 || defaultCfg ? '.aisaas/profile.yaml' : null,
    default_wrangler_config: defaultCfg,
    workers,
    missing_configs: missingConfigs,
    cycles,
    duplicate_names: duplicateNames,
    unknown_dependencies: unknownDependencies,
  }
}
