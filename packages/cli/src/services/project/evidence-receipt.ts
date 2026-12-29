import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { TargetEnv } from '@aisaaskit/contracts'
import { writeFileAtomicSecure } from '../../core/atomic-fs.js'
import { getGitHeadSha } from '../../core/git.js'
import { parseYaml } from '../../core/yaml.js'

export type EvidenceVerificationScope =
  | 'preview'
  | 'static'
  | 'local_browser'
  | 'local_miniflare'
  | 'sandbox_deployed'
  | 'payment_sandbox'
  | 'production_readback'

function normalizeEnvToken(raw: unknown): TargetEnv | null {
  if (typeof raw !== 'string') return null
  const val = raw.trim().toLowerCase()
  if (val === 'prod' || val === 'production') return 'production'
  if (val === 'sandbox') return 'sandbox'
  if (val === 'local') return 'local'
  return null
}

function readProjectIdBestEffort(dir: string): string | null {
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const parsed = parseYaml(readFileSync(profilePath, 'utf8'))
      for (const key of ['project_id', 'app_id', 'id', 'name'] as const) {
        const val = parsed[key]
        if (typeof val === 'string' && val.trim()) return val.trim()
      }
    } catch {
      // ignore malformed profile
    }
  }
  for (const rel of [
    'aisaas.config.ts',
    'aisaas.config.js',
    'aisaas.config.mjs',
    'aisaas.config.json',
  ]) {
    const abs = resolve(dir, rel)
    if (!existsSync(abs)) continue
    try {
      const raw = readFileSync(abs, 'utf8')
      if (rel.endsWith('.json')) {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        for (const key of ['projectId', 'project_id', 'id', 'slug'] as const) {
          if (typeof parsed[key] === 'string' && parsed[key].trim()) return parsed[key].trim()
        }
      } else {
        const m = /\b(?:projectId|project_id|appId|slug|id)\s*:\s*['"]([^'"]+)['"]/.exec(raw)
        if (m?.[1]?.trim()) return m[1].trim()
      }
    } catch {
      // ignore malformed config
    }
  }
  const base = basename(resolve(dir))
  return base || null
}

function readBuildDigestForEnvBestEffort(
  dir: string,
  env: TargetEnv,
): string | null {
  if (env !== 'sandbox' && env !== 'production') return null
  const candidates = [
    resolve(dir, '.aisaas', 'state', `build-proof-${env}.json`),
    resolve(dir, '.aisaas', 'state', 'build-proof.json'),
  ]
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
      if (filePath.endsWith('build-proof.json')) {
        const proofEnv = normalizeEnvToken(parsed.env)
        if (proofEnv && proofEnv !== env) continue
      }
      const digest =
        typeof parsed.build_proof_digest === 'string' && parsed.build_proof_digest.trim()
          ? parsed.build_proof_digest.trim()
          : typeof parsed.artifact_digest === 'string' && parsed.artifact_digest.trim()
            ? parsed.artifact_digest.trim()
            : null
      if (digest) return digest
    } catch {
      // ignore malformed build proof
    }
  }
  return null
}

function readLatestMatchingReleaseBestEffort(
  dir: string,
  env: TargetEnv,
  projectId: string | null,
): {
  release_id: string | null
  commit_sha: string | null
  build_digest: string | null
} | null {
  const candidates = [
    resolve(dir, '.aisaas', 'state', 'releases.json'),
    resolve(dir, '.aisaas', 'releases.json'),
  ]
  let best: {
    release_id: string | null
    commit_sha: string | null
    build_digest: string | null
    tsMs: number
    order: number
  } | null = null
  let order = 0
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { releases?: unknown[] }).releases)
          ? (parsed as { releases: unknown[] }).releases
          : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        if (normalizeEnvToken(rec.env ?? rec.environment) !== env) continue
        if (rec.simulated === true || rec.dry_run === true || rec.preview_only === true) continue
        const statusLower = String(rec.status ?? '').trim().toLowerCase()
        if (
          rec.ok === false ||
          rec.deployed === false ||
          rec.succeeded === false ||
          statusLower === 'failed' ||
          statusLower === 'fail'
        ) {
          continue
        }
        const recProject =
          typeof rec.project_id === 'string' && rec.project_id.trim()
            ? rec.project_id.trim()
            : typeof rec.app_id === 'string' && rec.app_id.trim()
              ? rec.app_id.trim()
              : null
        if (projectId && recProject && recProject !== projectId) continue
        const releaseId =
          typeof rec.release_id === 'string' && rec.release_id.trim()
            ? rec.release_id.trim()
            : typeof rec.id === 'string' && rec.id.trim()
              ? rec.id.trim()
              : null
        const commitSha =
          typeof rec.commit_sha === 'string' && rec.commit_sha.trim()
            ? rec.commit_sha.trim()
            : typeof rec.git_sha === 'string' && rec.git_sha.trim()
              ? rec.git_sha.trim()
              : null
        const buildDigest =
          typeof rec.build_proof_digest === 'string' && rec.build_proof_digest.trim()
            ? rec.build_proof_digest.trim()
            : typeof rec.artifact_digest === 'string' && rec.artifact_digest.trim()
              ? rec.artifact_digest.trim()
              : typeof rec.build_digest === 'string' && rec.build_digest.trim()
                ? rec.build_digest.trim()
                : null
        const tsRaw = rec.deployed_at ?? rec.created_at ?? rec.timestamp
        const tsMs = typeof tsRaw === 'string' && Number.isFinite(Date.parse(tsRaw)) ? Date.parse(tsRaw) : 0
        const curOrder = order++
        if (!best || tsMs > best.tsMs || (tsMs === best.tsMs && curOrder > best.order)) {
          best = { release_id: releaseId, commit_sha: commitSha, build_digest: buildDigest, tsMs, order: curOrder }
        }
      }
    } catch {
      // ignore malformed releases file
    }
  }
  return best
    ? {
        release_id: best.release_id,
        commit_sha: best.commit_sha,
        build_digest: best.build_digest,
      }
    : null
}

export function resolveProjectReceiptMetadata(opts: {
  dir: string
  env: TargetEnv
  projectId?: string | null
  releaseId?: string | null
  commitSha?: string | null
  buildDigest?: string | null
  executedAt?: string | null
}): {
  project_id: string | null
  env: TargetEnv
  release_id: string | null
  commit_sha: string | null
  build_digest: string | null
  executed_at: string
} {
  const projectId =
    (typeof opts.projectId === 'string' && opts.projectId.trim() ? opts.projectId.trim() : null) ??
    readProjectIdBestEffort(opts.dir)
  const latestRelease = readLatestMatchingReleaseBestEffort(opts.dir, opts.env, projectId)
  const releaseId =
    (typeof opts.releaseId === 'string' && opts.releaseId.trim() ? opts.releaseId.trim() : null) ??
    latestRelease?.release_id ??
    null
  const commitSha =
    (typeof opts.commitSha === 'string' && opts.commitSha.trim() ? opts.commitSha.trim() : null) ??
    getGitHeadSha(opts.dir) ??
    latestRelease?.commit_sha ??
    null
  const buildDigest =
    (typeof opts.buildDigest === 'string' && opts.buildDigest.trim()
      ? opts.buildDigest.trim()
      : null) ??
    readBuildDigestForEnvBestEffort(opts.dir, opts.env) ??
    latestRelease?.build_digest ??
    null
  const executedAt =
    typeof opts.executedAt === 'string' && opts.executedAt.trim()
      ? opts.executedAt.trim()
      : new Date().toISOString()

  return {
    project_id: projectId,
    env: opts.env,
    release_id: releaseId,
    commit_sha: commitSha,
    build_digest: buildDigest,
    executed_at: executedAt,
  }
}

/**
 * Atomically persist a project QA or deploy-verify evidence receipt under
 * `<projectDir>/.aisaas/state/<fileName>`.
 * Safe no-op when `dryRun` is true, when `<projectDir>/.aisaas` does not exist,
 * or when the filesystem is read-only.
 */
export function persistProjectEvidenceReceipt(opts: {
  dir: string
  fileName: string
  receipt: Record<string, unknown>
  dryRun?: boolean
}): string | null {
  if (opts.dryRun || !opts.dir) return null
  const aisaasDir = resolve(opts.dir, '.aisaas')
  if (!existsSync(aisaasDir)) return null
  const targetPath = join(aisaasDir, 'state', opts.fileName)
  try {
    writeFileAtomicSecure(targetPath, JSON.stringify(opts.receipt, null, 2) + '\n', 0o600)
    return targetPath
  } catch {
    return null
  }
}

/**
 * Atomically marks a matching release record in `<projectDir>/.aisaas/state/releases.json`
 * with `readback_verified: true` after deploy verification succeeds.
 */
export function markReleaseReadbackVerified(opts: {
  dir: string
  releaseId: string | null | undefined
  env: TargetEnv
  deployedUrl?: string | null
  verifiedAt?: string
  dryRun?: boolean
}): boolean {
  if (opts.dryRun || !opts.dir || !opts.releaseId) return false
  const releasesPath = resolve(opts.dir, '.aisaas', 'state', 'releases.json')
  if (!existsSync(releasesPath)) return false
  try {
    const parsed = JSON.parse(readFileSync(releasesPath, 'utf8')) as unknown
    const isArray = Array.isArray(parsed)
    const containerObj =
      !isArray && parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)
        : null
    const list = isArray
      ? (parsed as unknown[])
      : containerObj && Array.isArray(containerObj.releases)
        ? (containerObj.releases as unknown[])
        : null
    if (!list) return false

    const verifiedAt = opts.verifiedAt ?? new Date().toISOString()
    const verificationScope: EvidenceVerificationScope =
      opts.env === 'production'
        ? 'production_readback'
        : opts.env === 'sandbox'
          ? 'sandbox_deployed'
          : 'local_miniflare'

    let updated = false
    const nextList = list.map((item) => {
      if (!item || typeof item !== 'object') return item
      const rec = item as Record<string, unknown>
      const recId =
        typeof rec.release_id === 'string'
          ? rec.release_id
          : typeof rec.id === 'string'
            ? rec.id
            : null
      const recEnv = normalizeEnvToken(rec.env ?? rec.environment)
      if (recId === opts.releaseId && (!recEnv || recEnv === opts.env)) {
        updated = true
        return {
          ...rec,
          readback_verified: true,
          verification_scope: verificationScope,
          verified_at: verifiedAt,
          ...(!rec.deployed_url && opts.deployedUrl ? { deployed_url: opts.deployedUrl } : {}),
        }
      }
      return item
    })

    if (!updated) return false
    const nextPayload = isArray ? nextList : { ...containerObj, releases: nextList }
    writeFileAtomicSecure(releasesPath, JSON.stringify(nextPayload, null, 2) + '\n', 0o600)
    return true
  } catch {
    return false
  }
}
