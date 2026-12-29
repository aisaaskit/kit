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

import {
  PLACEHOLDER_DOMAINS,
  type GraduationConditionId,
  type LifecycleDetectedFacts,
  type LifecycleGateItem,
  type LifecycleNextOption,
  type LifecycleNextReport,
  type LifecycleRunMode,
  type LifecycleStageCode,
  type LifecycleStageId,
  type ParsedReleaseRecord,
} from './types.js'

export function isProductionCustomDomain(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^\*\./, '')
  if (!cleaned || !cleaned.includes('.')) return null
  if (cleaned.endsWith('.workers.dev') || cleaned.endsWith('.pages.dev')) return null
  if (cleaned.endsWith('.local') || cleaned.endsWith('.localhost')) return null
  if (cleaned.startsWith('sandbox.') || cleaned.startsWith('staging.')) return null
  if (PLACEHOLDER_DOMAINS.has(cleaned) || cleaned.endsWith('.example.com')) return null
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(cleaned)) return null
  return cleaned
}

export function readAisaasConfigMeta(dir: string): {
  exists: boolean
  projectId: string | null
  domain: string | null
  sandboxDomain: string | null
  capabilities: string[]
} {
  const candidates = [
    'aisaas.config.ts',
    'aisaas.config.js',
    'aisaas.config.mjs',
    'aisaas.config.json',
  ]
  for (const rel of candidates) {
    const abs = resolve(dir, rel)
    if (!existsSync(abs)) continue
    try {
      const raw = readFileSync(abs, 'utf8')
      if (rel.endsWith('.json')) {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const domainsObj =
          parsed.domains && typeof parsed.domains === 'object'
            ? (parsed.domains as Record<string, unknown>)
            : null
        const capabilities = Array.isArray(parsed.capabilities)
          ? parsed.capabilities.map((c) => String(c).trim().toLowerCase()).filter(Boolean)
          : []
        return {
          exists: true,
          projectId:
            typeof parsed.projectId === 'string'
              ? parsed.projectId
              : typeof parsed.id === 'string'
                ? parsed.id
                : typeof parsed.slug === 'string'
                  ? parsed.slug
                  : null,
          domain:
            typeof parsed.domain === 'string'
              ? parsed.domain
              : typeof domainsObj?.production === 'string'
                ? domainsObj.production
                : null,
          sandboxDomain:
            typeof parsed.sandboxDomain === 'string'
              ? parsed.sandboxDomain
              : typeof parsed.sandbox_domain === 'string'
                ? parsed.sandbox_domain
                : typeof domainsObj?.sandbox === 'string'
                  ? domainsObj.sandbox
                  : null,
          capabilities,
        }
      }
      const idMatch = /\b(?:projectId|project_id|appId|slug|id)\s*:\s*['"]([^'"]+)['"]/.exec(raw)
      const domainMatch = /\bdomain\s*:\s*['"]([^'"]+)['"]/.exec(raw)
      const sandboxMatch = /\b(?:sandboxDomain|sandbox_domain)\s*:\s*['"]([^'"]+)['"]/.exec(raw)
      const domainsBlockMatch = /\bdomains\s*:\s*\{([\s\S]*?)\}/.exec(raw)
      const domainsProdMatch = domainsBlockMatch
        ? /\bproduction\s*:\s*['"]([^'"]+)['"]/.exec(domainsBlockMatch[1] ?? '')
        : null
      const domainsSandboxMatch = domainsBlockMatch
        ? /\bsandbox\s*:\s*['"]([^'"]+)['"]/.exec(domainsBlockMatch[1] ?? '')
        : null
      const capabilities: string[] = []
      const capsMatch = /\bcapabilities\s*:\s*\[([^\]]*)\]/.exec(raw)
      if (capsMatch?.[1]) {
        for (const item of capsMatch[1].matchAll(/['"]([^'"]+)['"]/g)) {
          if (item[1]) capabilities.push(item[1].trim().toLowerCase())
        }
      }
      return {
        exists: true,
        projectId: idMatch?.[1]?.trim() || null,
        domain: domainMatch?.[1]?.trim() || domainsProdMatch?.[1]?.trim() || null,
        sandboxDomain: sandboxMatch?.[1]?.trim() || domainsSandboxMatch?.[1]?.trim() || null,
        capabilities,
      }
    } catch {
      return { exists: true, projectId: null, domain: null, sandboxDomain: null, capabilities: [] }
    }
  }
  return { exists: false, projectId: null, domain: null, sandboxDomain: null, capabilities: [] }
}

export function readProfileMeta(dir: string): {
  exists: boolean
  projectId: string | null
  domain: string | null
  sandboxDomain: string | null
  liveFlag: boolean
  capabilities: string[]
  monetization: string | null
  appType: string | null
  visibility: string | null
  seoApplicable: boolean | null
  distributionApplicable: boolean | null
} {
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (!existsSync(profilePath)) {
    return {
      exists: false,
      projectId: null,
      domain: null,
      sandboxDomain: null,
      liveFlag: false,
      capabilities: [],
      monetization: null,
      appType: null,
      visibility: null,
      seoApplicable: null,
      distributionApplicable: null,
    }
  }
  try {
    const parsed = parseYaml(readFileSync(profilePath, 'utf8'))
    const projectId =
      typeof parsed.project_id === 'string' && parsed.project_id.trim()
        ? parsed.project_id.trim()
        : typeof parsed.app_id === 'string' && parsed.app_id.trim()
          ? parsed.app_id.trim()
          : typeof parsed.id === 'string' && parsed.id.trim()
            ? parsed.id.trim()
            : typeof parsed.name === 'string' && parsed.name.trim()
              ? parsed.name.trim()
              : null
    const domain = typeof parsed.domain === 'string' ? parsed.domain : null
    const sandboxDomain =
      typeof parsed.sandbox_domain === 'string' ? parsed.sandbox_domain : null
    const statusStr = String(parsed.status ?? parsed.stage ?? '').toLowerCase()
    const liveFlag =
      statusStr === 'live' ||
      statusStr === 'production' ||
      parsed.deployed_production === true
    const capabilities = Array.isArray(parsed.capabilities)
      ? parsed.capabilities.map((c) => String(c).trim().toLowerCase()).filter(Boolean)
      : []
    const monetization =
      typeof parsed.monetization === 'string' && parsed.monetization.trim()
        ? parsed.monetization.trim().toLowerCase()
        : typeof parsed.monetization_model === 'string' && parsed.monetization_model.trim()
          ? parsed.monetization_model.trim().toLowerCase()
          : null
    const appType =
      typeof parsed.app_type === 'string' && parsed.app_type.trim()
        ? parsed.app_type.trim().toLowerCase()
        : typeof parsed.type === 'string' && parsed.type.trim()
          ? parsed.type.trim().toLowerCase()
          : null
    const visibility =
      typeof parsed.visibility === 'string' && parsed.visibility.trim()
        ? parsed.visibility.trim().toLowerCase()
        : null
    const seoApplicable = typeof parsed.seo_applicable === 'boolean' ? parsed.seo_applicable : null
    const distributionApplicable =
      typeof parsed.distribution_applicable === 'boolean' ? parsed.distribution_applicable : null
    return {
      exists: true,
      projectId,
      domain,
      sandboxDomain,
      liveFlag,
      capabilities,
      monetization,
      appType,
      visibility,
      seoApplicable,
      distributionApplicable,
    }
  } catch {
    return {
      exists: true,
      projectId: null,
      domain: null,
      sandboxDomain: null,
      liveFlag: false,
      capabilities: [],
      monetization: null,
      appType: null,
      visibility: null,
      seoApplicable: null,
      distributionApplicable: null,
    }
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CF_KV_ID_RE = /^[0-9a-f]{32}$/i
const PLACEHOLDER_RESOURCE_ID_RE =
  /^(?:REPLACE_WITH_|YOUR_|PLACEHOLDER|DUMMY|CHANGEME|TODO|local-|sandbox-|prod-.*-(?:d1|kv)$|<.*>)/i

export function isPlaceholderD1DatabaseId(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const val = raw.trim()
  if (!val) return true
  if (PLACEHOLDER_RESOURCE_ID_RE.test(val)) return true
  return !UUID_RE.test(val)
}

export function isPlaceholderKvNamespaceId(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const val = raw.trim()
  if (!val) return true
  if (PLACEHOLDER_RESOURCE_ID_RE.test(val)) return true
  return !CF_KV_ID_RE.test(val) && !UUID_RE.test(val)
}

export function inspectWranglerLifecycleSignals(wranglerPaths: Array<{ absolute: string }>): {
  hasSandboxEnv: boolean
  productionDomains: string[]
  workerName: string | null
  hasProductionPlaceholderResource: boolean
} {
  let hasSandboxEnv = false
  let workerName: string | null = null
  let hasProductionPlaceholderResource = false
  const domains = new Set<string>()

  const checkResourceBindings = (block: {
    d1_databases?: Array<{ database_id?: unknown }>
    kv_namespaces?: Array<{ id?: unknown }>
  } | undefined) => {
    if (!block) return
    for (const d1 of block.d1_databases ?? []) {
      if (d1 && typeof d1 === 'object' && 'database_id' in d1 && isPlaceholderD1DatabaseId(d1.database_id)) {
        hasProductionPlaceholderResource = true
      }
    }
    for (const kv of block.kv_namespaces ?? []) {
      if (kv && typeof kv === 'object' && 'id' in kv && isPlaceholderKvNamespaceId(kv.id)) {
        hasProductionPlaceholderResource = true
      }
    }
  }

  for (const cfg of wranglerPaths) {
    let raw: string
    try {
      raw = readFileSync(cfg.absolute, 'utf8')
    } catch {
      continue
    }
    const isToml = cfg.absolute.toLowerCase().endsWith('.toml')
    if (isToml) {
      if (!workerName) {
        const nameMatch = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(raw)
        if (nameMatch?.[1]) workerName = nameMatch[1].trim()
      }
      if (/\[env\.sandbox\b/.test(raw) || /\bsandbox\b/i.test(workerName ?? '')) {
        hasSandboxEnv = true
      }
      for (const m of raw.matchAll(/pattern\s*=\s*["']([^"']+)["']/g)) {
        const d = isProductionCustomDomain(m[1])
        if (d) domains.add(d)
      }
      for (const m of raw.matchAll(/routes\s*=\s*\[([^\]]*)\]/g)) {
        for (const item of (m[1] ?? '').matchAll(/["']([^"']+)["']/g)) {
          const d = isProductionCustomDomain(item[1])
          if (d) domains.add(d)
        }
      }
      for (const m of raw.matchAll(/(?:SITE_URL|PUBLIC_ORIGIN|APP_URL|CANONICAL_ORIGIN)\s*=\s*["']([^"']+)["']/g)) {
        const d = isProductionCustomDomain(m[1])
        if (d) domains.add(d)
      }
      // Inspect TOML production bindings (either [env.production]/[env.prod] or top-level if no env.production)
      const prodSectionMatch = /\[(?:\[)?env\.(?:production|prod)\b[\s\S]*?(?=\n\[(?:\[)?env\.(?!production\b|prod\b)|$)/.exec(raw)
      const sectionToInspect = prodSectionMatch
        ? prodSectionMatch[0]
        : raw.split(/\n\[(?:\[)?env\./)[0] ?? ''
      for (const m of sectionToInspect.matchAll(/\bdatabase_id\s*=\s*["']([^"']*)["']/g)) {
        if (isPlaceholderD1DatabaseId(m[1])) {
          hasProductionPlaceholderResource = true
        }
      }
      for (const m of sectionToInspect.matchAll(/\[\[(?:env\.(?:production|prod)\.)?kv_namespaces\]\][\s\S]*?\bid\s*=\s*["']([^"']*)["']/g)) {
        if (isPlaceholderKvNamespaceId(m[1])) {
          hasProductionPlaceholderResource = true
        }
      }
    } else {
      try {
        const parsed = parseJsonc(raw) as {
          name?: string
          routes?: Array<{ pattern?: string; custom_domain?: boolean } | string>
          vars?: Record<string, unknown>
          d1_databases?: Array<{ database_id?: unknown }>
          kv_namespaces?: Array<{ id?: unknown }>
          env?: Record<
            string,
            {
              name?: string
              routes?: Array<{ pattern?: string; custom_domain?: boolean } | string>
              vars?: Record<string, unknown>
              d1_databases?: Array<{ database_id?: unknown }>
              kv_namespaces?: Array<{ id?: unknown }>
            }
          >
        }
        if (!workerName && typeof parsed.name === 'string') {
          workerName = parsed.name.trim()
        }
        if (parsed.env?.sandbox || /\bsandbox\b/i.test(workerName ?? '')) {
          hasSandboxEnv = true
        }
        const collectRoutes = (
          routes: Array<{ pattern?: string; custom_domain?: boolean } | string> | undefined,
        ) => {
          for (const route of routes ?? []) {
            const pattern = typeof route === 'string' ? route : route?.pattern
            const d = isProductionCustomDomain(pattern)
            if (d) domains.add(d)
          }
        }
        const collectOriginVars = (vars: Record<string, unknown> | undefined) => {
          if (!vars) return
          for (const key of ['SITE_URL', 'PUBLIC_ORIGIN', 'APP_URL', 'CANONICAL_ORIGIN']) {
            if (typeof vars[key] === 'string') {
              const d = isProductionCustomDomain(vars[key])
              if (d) domains.add(d)
            }
          }
        }
        collectRoutes(parsed.routes)
        collectOriginVars(parsed.vars)
        const prodEnvBlock = parsed.env?.production ?? parsed.env?.prod
        if (prodEnvBlock) {
          checkResourceBindings(prodEnvBlock)
        } else {
          checkResourceBindings(parsed)
        }
        for (const [envName, envBlock] of Object.entries(parsed.env ?? {})) {
          if (envName.toLowerCase() === 'sandbox') {
            hasSandboxEnv = true
            continue
          }
          collectRoutes(envBlock?.routes)
          collectOriginVars(envBlock?.vars)
        }
      } catch {
        // fallback regex scan on malformed jsonc
        if (/"sandbox"\s*:/.test(raw)) hasSandboxEnv = true
      }
    }
  }

  return {
    hasSandboxEnv,
    productionDomains: Array.from(domains).sort(),
    workerName,
    hasProductionPlaceholderResource,
  }
}

const VALID_VERIFICATION_SCOPES = new Set<VerificationScope>([
  'preview',
  'static',
  'local_browser',
  'local_miniflare',
  'sandbox_deployed',
  'payment_sandbox',
  'production_readback',
])

const FAILED_STATUS_VALUES = new Set([
  'fail',
  'failed',
  'error',
  'aborted',
  'canceled',
  'cancelled',
  'rolled_back',
  'reverted',
])

const SIMULATED_STATUS_VALUES = new Set(['preview', 'dry_run', 'simulated'])

export function parseVerificationScope(raw: unknown): VerificationScope | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().toLowerCase() as VerificationScope
  return VALID_VERIFICATION_SCOPES.has(trimmed) ? trimmed : null
}

export function normalizeLifecycleEnv(raw: unknown): 'local' | 'sandbox' | 'production' | null {
  if (typeof raw !== 'string') return null
  const val = raw.trim().toLowerCase()
  if (val === 'prod' || val === 'production') return 'production'
  if (val === 'sandbox') return 'sandbox'
  if (val === 'local') return 'local'
  return null
}

export function parseIsoTimestampMs(raw: unknown): { iso: string | null; ms: number | null } {
  if (typeof raw !== 'string') return { iso: null, ms: null }
  const trimmed = raw.trim()
  if (!trimmed) return { iso: null, ms: null }
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return { iso: null, ms: null }
  return { iso: trimmed, ms }
}

export function commitsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  const na = a.trim().toLowerCase()
  const nb = b.trim().toLowerCase()
  if (na.length < 7 || nb.length < 7) return false
  return na === nb || na.startsWith(nb) || nb.startsWith(na)
}

export function readBuildProofDigestForEnv(
  dir: string,
  env: 'sandbox' | 'production',
): string | null {
  const candidates = [
    resolve(dir, '.aisaas', 'state', `build-proof-${env}.json`),
    resolve(dir, '.aisaas', 'state', 'build-proof.json'),
  ]
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
      if (filePath.endsWith('build-proof.json')) {
        const proofEnv = normalizeLifecycleEnv(parsed.env)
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
      // ignore malformed build-proof
    }
  }
  return null
}

export function readLocalReleases(dir: string): ParsedReleaseRecord[] {
  const candidates = [
    resolve(dir, '.aisaas', 'state', 'releases.json'),
    resolve(dir, '.aisaas', 'releases.json'),
  ]
  const records: ParsedReleaseRecord[] = []
  let order = 0
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    const relPath = relative(dir, filePath)
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { releases?: unknown[] }).releases)
          ? (parsed as { releases: unknown[] }).releases
          : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const env = normalizeLifecycleEnv(rec.env ?? rec.environment)
        if (!env) continue
        const releaseId =
          typeof rec.release_id === 'string' && rec.release_id.trim()
            ? rec.release_id.trim()
            : typeof rec.id === 'string' && rec.id.trim()
              ? rec.id.trim()
              : null
        const projectId =
          typeof rec.project_id === 'string' && rec.project_id.trim()
            ? rec.project_id.trim()
            : typeof rec.app_id === 'string' && rec.app_id.trim()
              ? rec.app_id.trim()
              : null
        const urlRaw =
          typeof rec.deployed_url === 'string' && rec.deployed_url.trim()
            ? rec.deployed_url.trim()
            : typeof rec.url === 'string' && rec.url.trim()
              ? rec.url.trim()
              : typeof rec.site_url === 'string' && rec.site_url.trim()
                ? rec.site_url.trim()
                : typeof rec.worker_url === 'string' && rec.worker_url.trim()
                  ? rec.worker_url.trim()
                  : typeof rec.preview_url === 'string' && rec.preview_url.trim()
                    ? rec.preview_url.trim()
                    : null
        const commitSha =
          typeof rec.commit_sha === 'string' && rec.commit_sha.trim()
            ? rec.commit_sha.trim()
            : typeof rec.git_sha === 'string' && rec.git_sha.trim()
              ? rec.git_sha.trim()
              : typeof rec.commit === 'string' && rec.commit.trim()
                ? rec.commit.trim()
                : null
        const buildDigest =
          typeof rec.build_proof_digest === 'string' && rec.build_proof_digest.trim()
            ? rec.build_proof_digest.trim()
            : typeof rec.artifact_digest === 'string' && rec.artifact_digest.trim()
              ? rec.artifact_digest.trim()
              : typeof rec.build_digest === 'string' && rec.build_digest.trim()
                ? rec.build_digest.trim()
                : null
        const providerVersionId =
          typeof rec.provider_version_id === 'string' && rec.provider_version_id.trim()
            ? rec.provider_version_id.trim()
            : typeof rec.version_id === 'string' && rec.version_id.trim()
              ? rec.version_id.trim()
              : null
        const tsParsed = parseIsoTimestampMs(
          rec.deployed_at ?? rec.created_at ?? rec.timestamp ?? null,
        )
        const statusLower = String(rec.status ?? '').trim().toLowerCase()
        const verdictLower = String(rec.verdict ?? '').trim().toLowerCase()
        const simulated =
          rec.simulated === true ||
          rec.dry_run === true ||
          rec.preview_only === true ||
          SIMULATED_STATUS_VALUES.has(statusLower)
        const failed =
          rec.ok === false ||
          rec.deployed === false ||
          rec.succeeded === false ||
          rec.error != null ||
          FAILED_STATUS_VALUES.has(statusLower) ||
          verdictLower === 'fail' ||
          verdictLower === 'failed'
        const readbackObj =
          rec.readback && typeof rec.readback === 'object'
            ? (rec.readback as Record<string, unknown>)
            : null
        const explicitScope =
          parseVerificationScope(rec.verification_scope) ??
          parseVerificationScope(readbackObj?.verification_scope)
        const inlineReadbackVerified =
          !failed &&
          !simulated &&
          (rec.readback_verified === true ||
            (rec.verified === true && (env !== 'production' || explicitScope === 'production_readback' || rec.health_ok === true || readbackObj !== null)) ||
            (readbackObj !== null &&
              (readbackObj.verified === true || readbackObj.passed === true) &&
              readbackObj.ok !== false &&
              readbackObj.failed !== true))

        records.push({
          release_id: releaseId,
          project_id: projectId,
          env,
          url: urlRaw,
          commit_sha: commitSha,
          build_digest: buildDigest,
          provider_version_id: providerVersionId,
          timestamp: tsParsed.iso,
          timestamp_ms: tsParsed.ms,
          failed,
          simulated,
          inline_readback_verified: inlineReadbackVerified,
          verification_scope: explicitScope,
          source_file: relPath,
          order: order++,
        })
      }
    } catch {
      // ignore malformed release file
    }
  }
  return records
}

export interface NormalizedEvidenceRecord {
  source: string
  project_id: string | null
  env: 'local' | 'sandbox' | 'production' | null
  release_id: string | null
  commit_sha: string | null
  build_digest: string | null
  executed_at: string | null
  executed_at_ms: number | null
  sort_ms: number
  verification_scope: VerificationScope | null
  runtime_verified: boolean | null
  browser_verified: boolean | null
  screenshots_count: number
  required: number | null
  passed_count: number | null
  failed_count: number | null
  can_proceed: boolean | null
  is_preview: boolean
  outcome: 'passed' | 'failed' | 'inconclusive'
  raw_verdict: string | null
  data: Record<string, unknown>
  raw: Record<string, unknown>
}

export function extractEvidenceEntriesFromFile(
  dir: string,
  absPath: string,
): NormalizedEvidenceRecord[] {
  if (!existsSync(absPath)) return []
  const relSource = relative(dir, absPath)
  let fileMtimeMs = 0
  try {
    fileMtimeMs = statSync(absPath).mtimeMs
  } catch {
    fileMtimeMs = 0
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(absPath, 'utf8'))
  } catch {
    return []
  }

  const rawItems: Record<string, unknown>[] = []
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        rawItems.push(item as Record<string, unknown>)
      }
    }
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    const listCandidate = Array.isArray(obj.reports)
      ? obj.reports
      : Array.isArray(obj.records)
        ? obj.records
        : Array.isArray(obj.history)
          ? obj.history
          : null
    if (listCandidate) {
      for (const item of listCandidate) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          rawItems.push(item as Record<string, unknown>)
        }
      }
    } else {
      rawItems.push(obj)
    }
  }

  const out: NormalizedEvidenceRecord[] = []
  for (let idx = 0; idx < rawItems.length; idx++) {
    const raw = rawItems[idx]!
    const data =
      raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
        ? (raw.data as Record<string, unknown>)
        : raw
    const ev =
      data.evidence && typeof data.evidence === 'object' && !Array.isArray(data.evidence)
        ? (data.evidence as Record<string, unknown>)
        : raw.evidence && typeof raw.evidence === 'object' && !Array.isArray(raw.evidence)
          ? (raw.evidence as Record<string, unknown>)
          : null
    const targetObj =
      raw.target && typeof raw.target === 'object' && !Array.isArray(raw.target)
        ? (raw.target as Record<string, unknown>)
        : null
    const executionObj =
      raw.execution && typeof raw.execution === 'object' && !Array.isArray(raw.execution)
        ? (raw.execution as Record<string, unknown>)
        : null
    const latestRelObj =
      data.latest_release && typeof data.latest_release === 'object' && !Array.isArray(data.latest_release)
        ? (data.latest_release as Record<string, unknown>)
        : null

    const pickString = (...vals: unknown[]): string | null => {
      for (const v of vals) {
        if (typeof v === 'string' && v.trim()) return v.trim()
      }
      return null
    }

    const projectId = pickString(
      ev?.project_id,
      data.project_id,
      data.app_slug,
      targetObj?.project_id,
      latestRelObj?.project_id,
      raw.project_id,
    )
    const env =
      normalizeLifecycleEnv(ev?.env) ??
      normalizeLifecycleEnv(data.env) ??
      normalizeLifecycleEnv(targetObj?.env) ??
      normalizeLifecycleEnv(latestRelObj?.env) ??
      normalizeLifecycleEnv(raw.env)
    const releaseId = pickString(
      ev?.release_id,
      data.release_id,
      latestRelObj?.release_id,
      raw.release_id,
    )
    const commitSha = pickString(
      ev?.commit_sha,
      data.commit_sha,
      latestRelObj?.commit_sha,
      raw.commit_sha,
    )
    const buildDigest = pickString(
      ev?.build_digest,
      ev?.build_proof_digest,
      data.build_digest,
      data.build_proof_digest,
      data.artifact_digest,
      latestRelObj?.build_proof_digest,
      latestRelObj?.artifact_digest,
      raw.build_digest,
      raw.build_proof_digest,
    )
    const tsParsed = parseIsoTimestampMs(
      ev?.executed_at ??
        data.executed_at ??
        data.created_at ??
        raw.executed_at ??
        raw.created_at ??
        raw.timestamp ??
        null,
    )
    const isPreview =
      data.dry_run === true ||
      data.preview_only === true ||
      raw.dry_run === true ||
      raw.preview_only === true ||
      executionObj?.mode === 'preview'
    const explicitScope =
      parseVerificationScope(ev?.verification_scope) ??
      parseVerificationScope(data.verification_scope) ??
      parseVerificationScope(raw.verification_scope)
    const runtimeVerified: boolean | null =
      typeof ev?.runtime_verified === 'boolean'
        ? ev.runtime_verified
        : typeof data.runtime_verified === 'boolean'
          ? data.runtime_verified
          : typeof raw.runtime_verified === 'boolean'
            ? raw.runtime_verified
            : null
    const verificationScope: VerificationScope | null =
      explicitScope ??
      (isPreview ? 'preview' : runtimeVerified === false ? 'static' : null)

    const browserEv =
      data.browser_evidence && typeof data.browser_evidence === 'object'
        ? (data.browser_evidence as Record<string, unknown>)
        : null
    const browserShots = new Set<string>()
    if (browserEv && browserEv.available === true) {
      if (Array.isArray(browserEv.screenshots)) {
        for (const s of browserEv.screenshots) {
          if (typeof s === 'string' && s.trim()) browserShots.add(s.trim())
        }
      }
      if (typeof browserEv.screenshot_path === 'string' && browserEv.screenshot_path.trim()) {
        browserShots.add(browserEv.screenshot_path.trim())
      }
      if (
        typeof browserEv.mobile_screenshot_path === 'string' &&
        browserEv.mobile_screenshot_path.trim()
      ) {
        browserShots.add(browserEv.mobile_screenshot_path.trim())
      }
      if (Array.isArray(browserEv.pages)) {
        for (const p of browserEv.pages) {
          if (!p || typeof p !== 'object') continue
          const pr = p as Record<string, unknown>
          if (typeof pr.screenshot_path === 'string' && pr.screenshot_path.trim()) {
            browserShots.add(pr.screenshot_path.trim())
          }
          if (typeof pr.mobile_screenshot_path === 'string' && pr.mobile_screenshot_path.trim()) {
            browserShots.add(pr.mobile_screenshot_path.trim())
          }
        }
      }
    }
    const screenshotsCount =
      typeof ev?.screenshots_count === 'number' && Number.isFinite(ev.screenshots_count)
        ? ev.screenshots_count
        : typeof data.screenshots_count === 'number' && Number.isFinite(data.screenshots_count)
          ? data.screenshots_count
          : browserShots.size
    const browserVerified: boolean | null =
      typeof ev?.browser_verified === 'boolean'
        ? ev.browser_verified
        : typeof data.browser_verified === 'boolean'
          ? data.browser_verified
          : browserEv
            ? browserEv.available === true &&
              String(browserEv.verdict ?? '').toLowerCase() === 'passed' &&
              screenshotsCount > 0
            : null

    const required =
      typeof data.required === 'number' && Number.isFinite(data.required)
        ? data.required
        : typeof raw.required === 'number' && Number.isFinite(raw.required)
          ? raw.required
          : null
    const passedCount =
      typeof data.passed === 'number' && Number.isFinite(data.passed)
        ? data.passed
        : typeof data.steps_passed === 'number' && Number.isFinite(data.steps_passed)
          ? data.steps_passed
          : null
    const failedCount =
      typeof data.failed === 'number' && Number.isFinite(data.failed)
        ? data.failed
        : typeof raw.failed === 'number' && Number.isFinite(raw.failed)
          ? raw.failed
          : null
    const canProceed: boolean | null =
      typeof raw.can_proceed === 'boolean'
        ? raw.can_proceed
        : typeof data.can_proceed === 'boolean'
          ? data.can_proceed
          : null

    const rawVerdictStr = pickString(raw.verdict, data.verdict, raw.status, data.status)
    const verdictLower = rawVerdictStr ? rawVerdictStr.toLowerCase() : null

    const isFailed =
      verdictLower === 'fail' ||
      verdictLower === 'failed' ||
      raw.ok === false ||
      (data.passed === false && !isPreview) ||
      (raw.passed === false && !isPreview) ||
      data.verified === false ||
      raw.verified === false ||
      (failedCount !== null && failedCount > 0)

    const isInconclusive =
      !isFailed &&
      (isPreview ||
        runtimeVerified === false ||
        canProceed === false ||
        verdictLower === 'inconclusive' ||
        verdictLower === 'not_applicable' ||
        (required !== null && required <= 0))

    const explicitPassSignal =
      verdictLower === 'pass' ||
      verdictLower === 'passed' ||
      data.verified === true ||
      raw.verified === true ||
      (typeof data.passed === 'boolean' && data.passed === true) ||
      (typeof raw.passed === 'boolean' && raw.passed === true)

    const outcome: 'passed' | 'failed' | 'inconclusive' = isFailed
      ? 'failed'
      : isInconclusive
        ? 'inconclusive'
        : explicitPassSignal
          ? 'passed'
          : 'inconclusive'

    out.push({
      source: rawItems.length > 1 ? `${relSource}#${idx}` : relSource,
      project_id: projectId,
      env,
      release_id: releaseId,
      commit_sha: commitSha,
      build_digest: buildDigest,
      executed_at: tsParsed.iso,
      executed_at_ms: tsParsed.ms,
      sort_ms: tsParsed.ms ?? fileMtimeMs + idx,
      verification_scope: verificationScope,
      runtime_verified: runtimeVerified,
      browser_verified: browserVerified,
      screenshots_count: screenshotsCount,
      required,
      passed_count: passedCount,
      failed_count: failedCount,
      can_proceed: canProceed,
      is_preview: isPreview,
      outcome,
      raw_verdict: verdictLower,
      data,
      raw,
    })
  }
  return out
}

export function readEvidenceCandidates(dir: string, relPaths: readonly string[]): NormalizedEvidenceRecord[] {
  const all: NormalizedEvidenceRecord[] = []
  for (const rel of relPaths) {
    all.push(...extractEvidenceEntriesFromFile(dir, resolve(dir, rel)))
  }
  return all.sort((a, b) => b.sort_ms - a.sort_ms)
}

export function validateEvidenceForCurrentVersion(
  rec: NormalizedEvidenceRecord,
  opts: {
    expectedProjectId: string | null
    requiredEnv?: 'sandbox' | 'production'
    allowedScopes: readonly VerificationScope[]
    currentReleaseId?: string | null
    requireReleaseId?: boolean
    currentCommitSha: string | null
    currentBuildDigest: string | null
    requireScreenshots?: boolean
    requireNonZeroRequired?: boolean
  },
): string[] {
  const reasons: string[] = []
  if (rec.is_preview) reasons.push('preview_only')
  if (rec.runtime_verified === false) reasons.push('runtime_verified_false')
  if (rec.can_proceed === false) reasons.push('can_proceed_false')
  if (rec.raw_verdict === 'inconclusive') reasons.push('verdict_inconclusive')
  if (rec.outcome === 'failed') reasons.push('verdict_failed')
  if (rec.outcome !== 'passed' && !reasons.includes('verdict_failed') && !reasons.includes('verdict_inconclusive')) {
    reasons.push('missing_explicit_pass_verdict')
  }
  if (!rec.project_id) {
    reasons.push('missing_project_id')
  } else if (opts.expectedProjectId && rec.project_id !== opts.expectedProjectId) {
    reasons.push(`project_id_mismatch(${rec.project_id}!=${opts.expectedProjectId})`)
  }
  if (opts.requiredEnv) {
    if (!rec.env) reasons.push('missing_env')
    else if (rec.env !== opts.requiredEnv) reasons.push(`env_mismatch(${rec.env}!=${opts.requiredEnv})`)
  }
  if (!rec.verification_scope) {
    reasons.push('missing_verification_scope')
  } else if (!opts.allowedScopes.includes(rec.verification_scope)) {
    reasons.push(`insufficient_verification_scope(${rec.verification_scope})`)
  }
  if (!rec.executed_at_ms) {
    reasons.push('missing_executed_at')
  }
  if (opts.requireReleaseId) {
    if (!opts.currentReleaseId) {
      reasons.push('missing_current_release')
    } else if (!rec.release_id) {
      reasons.push('missing_release_id')
    } else if (rec.release_id !== opts.currentReleaseId) {
      reasons.push(`release_id_mismatch(${rec.release_id}!=${opts.currentReleaseId})`)
    }
  } else if (opts.currentReleaseId && rec.release_id && rec.release_id !== opts.currentReleaseId) {
    reasons.push(`release_id_mismatch(${rec.release_id}!=${opts.currentReleaseId})`)
  }
  if (!rec.commit_sha && !rec.build_digest) {
    reasons.push('missing_commit_or_build_digest')
  }
  if (opts.currentCommitSha) {
    if (!rec.commit_sha) reasons.push('missing_commit_sha')
    else if (!commitsMatch(rec.commit_sha, opts.currentCommitSha)) {
      reasons.push(`stale_commit_sha(${rec.commit_sha.slice(0, 7)}!=${opts.currentCommitSha.slice(0, 7)})`)
    }
  }
  if (opts.currentBuildDigest && rec.build_digest && rec.build_digest !== opts.currentBuildDigest) {
    reasons.push('stale_build_digest')
  }
  if (opts.requireNonZeroRequired && rec.required !== null && rec.required <= 0) {
    reasons.push('zero_required_checks')
  }
  if (opts.requireScreenshots && rec.screenshots_count <= 0) {
    reasons.push('zero_screenshots')
  }
  return reasons
}

export function isRelevantFailureForProjectEnv(
  rec: NormalizedEvidenceRecord,
  expectedProjectId: string | null,
  targetEnv: 'sandbox' | 'production' | null,
  currentReleaseId: string | null,
  currentCommitSha: string | null,
): boolean {
  if (rec.outcome !== 'failed') return false
  if (rec.project_id && expectedProjectId && rec.project_id !== expectedProjectId) return false
  if (targetEnv && rec.env && rec.env !== targetEnv) return false
  if (currentReleaseId && rec.release_id && rec.release_id !== currentReleaseId) return false
  if (currentCommitSha && rec.commit_sha && !commitsMatch(rec.commit_sha, currentCommitSha)) return false
  return true
}

export function readExplicitGateEntry(
  rec: NormalizedEvidenceRecord,
  gateId: GraduationConditionId,
): { passed?: boolean; status?: string; detail?: string; visual_review_status?: 'approved' | 'pending_human_review' } | null {
  const gatesObj =
    rec.data.graduation_gates && typeof rec.data.graduation_gates === 'object'
      ? (rec.data.graduation_gates as Record<string, unknown>)
      : rec.data.gates && typeof rec.data.gates === 'object'
        ? (rec.data.gates as Record<string, unknown>)
        : null
  if (!gatesObj) return null
  const entry = gatesObj[gateId]
  if (typeof entry === 'boolean') return { passed: entry, status: entry ? 'passed' : 'failed' }
  if (!entry || typeof entry !== 'object') return null
  const obj = entry as Record<string, unknown>
  const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : undefined
  const passed =
    typeof obj.passed === 'boolean'
      ? obj.passed
      : status === 'passed' || status === 'pass'
        ? true
        : status === 'failed' || status === 'fail'
          ? false
          : undefined
  const visualReview =
    obj.visual_review_status === 'approved' || obj.human_visual_review === 'approved' || obj.visual_review_approved === true
      ? 'approved'
      : 'pending_human_review'
  return {
    passed,
    status,
    detail: typeof obj.detail === 'string' ? obj.detail : undefined,
    visual_review_status: visualReview,
  }
}

export function evaluateCurrentReleaseSelection(
  releases: readonly ParsedReleaseRecord[],
  opts: {
    env: 'sandbox' | 'production'
    expectedProjectId: string | null
    currentCommitSha: string | null
    currentBuildDigest: string | null
  },
): {
  nonForeignValidForAwareness: ParsedReleaseRecord[]
  latestNonSimulated: ParsedReleaseRecord | null
  latestReleaseFailed: boolean
  validCurrentRelease: ParsedReleaseRecord | null
  gaps: string[]
  rejectedReleases: Array<{ source: string; reasons: string[] }>
} {
  const envReleases = releases.filter((r) => r.env === opts.env)
  const rejectedReleases: Array<{ source: string; reasons: string[] }> = []
  const projectScoped: ParsedReleaseRecord[] = []

  for (const r of envReleases) {
    if (r.project_id && opts.expectedProjectId && r.project_id !== opts.expectedProjectId) {
      rejectedReleases.push({
        source: `${r.source_file}:${r.release_id ?? r.order}`,
        reasons: [`project_id_mismatch(${r.project_id}!=${opts.expectedProjectId})`],
      })
      continue
    }
    if (r.simulated) {
      rejectedReleases.push({
        source: `${r.source_file}:${r.release_id ?? r.order}`,
        reasons: ['release_simulated_or_preview'],
      })
      continue
    }
    projectScoped.push(r)
  }

  projectScoped.sort((a, b) => (a.timestamp_ms ?? -1) - (b.timestamp_ms ?? -1) || a.order - b.order)
  const latestNonSimulated = projectScoped.at(-1) ?? null
  const latestReleaseFailed = Boolean(latestNonSimulated?.failed)
  const nonForeignValidForAwareness = projectScoped.filter((r) => !r.failed)

  const gaps: string[] = []
  if (!latestNonSimulated) {
    gaps.push(`No valid ${opts.env} release recorded for current project`)
    return {
      nonForeignValidForAwareness,
      latestNonSimulated,
      latestReleaseFailed,
      validCurrentRelease: null,
      gaps,
      rejectedReleases,
    }
  }
  if (latestNonSimulated.failed) {
    gaps.push(`Latest ${opts.env} release (${latestNonSimulated.release_id ?? 'unknown'}) failed`)
    return {
      nonForeignValidForAwareness,
      latestNonSimulated,
      latestReleaseFailed,
      validCurrentRelease: null,
      gaps,
      rejectedReleases,
    }
  }

  const bindingReasons: string[] = []
  if (!latestNonSimulated.release_id) bindingReasons.push('missing_release_id')
  if (!latestNonSimulated.project_id) bindingReasons.push('missing_project_id')
  if (!latestNonSimulated.timestamp_ms) bindingReasons.push('missing_deployed_at')
  if (!latestNonSimulated.commit_sha && !latestNonSimulated.build_digest) {
    bindingReasons.push('missing_commit_or_build_digest')
  }
  if (opts.currentCommitSha) {
    if (!latestNonSimulated.commit_sha) {
      bindingReasons.push('missing_commit_sha')
    } else if (!commitsMatch(latestNonSimulated.commit_sha, opts.currentCommitSha)) {
      bindingReasons.push(
        `stale_commit_sha(${latestNonSimulated.commit_sha.slice(0, 7)}!=${opts.currentCommitSha.slice(0, 7)})`,
      )
    }
  }
  if (
    opts.currentBuildDigest &&
    latestNonSimulated.build_digest &&
    latestNonSimulated.build_digest !== opts.currentBuildDigest
  ) {
    bindingReasons.push('stale_build_digest')
  }

  if (bindingReasons.length > 0) {
    rejectedReleases.push({
      source: `${latestNonSimulated.source_file}:${latestNonSimulated.release_id ?? latestNonSimulated.order}`,
      reasons: bindingReasons,
    })
    gaps.push(
      `Latest ${opts.env} release lacks valid current-version binding (${bindingReasons.join(', ')})`,
    )
    return {
      nonForeignValidForAwareness,
      latestNonSimulated,
      latestReleaseFailed,
      validCurrentRelease: null,
      gaps,
      rejectedReleases,
    }
  }

  return {
    nonForeignValidForAwareness,
    latestNonSimulated,
    latestReleaseFailed,
    validCurrentRelease: latestNonSimulated,
    gaps,
    rejectedReleases,
  }
}

export function inspectWalkthroughEvidence(
  dir: string,
  opts?: {
    expectedProjectId?: string | null
    currentReleaseId?: string | null
    currentCommitSha?: string | null
    currentBuildDigest?: string | null
  },
): {
  detected: boolean
  passed: boolean
  failed: boolean
  latestValid: NormalizedEvidenceRecord | null
  records: NormalizedEvidenceRecord[]
  rejected: Array<{ source: string; reasons: string[] }>
} {
  const reportCandidates = [
    '.aisaas/walkthrough/report.json',
    '.aisaas/walkthrough/walkthrough-report.json',
    '.aisaas/walkthrough/summary.json',
    '.aisaas/state/walkthrough.json',
    '.aisaas/state/walkthrough-sandbox.json',
    '.aisaas/state/sandbox-verify.json',
    '.aisaas/state/qa-walkthrough.json',
    '.aisaas/state/qa-walkthrough-sandbox.json',
  ]
  const records = readEvidenceCandidates(dir, reportCandidates)
  const detected = records.length > 0 || reportCandidates.some((rel) => existsSync(resolve(dir, rel)))
  const expectedProjectId = opts?.expectedProjectId ?? null
  const currentReleaseId = opts?.currentReleaseId ?? null
  const currentCommitSha = opts?.currentCommitSha ?? null
  const currentBuildDigest = opts?.currentBuildDigest ?? null

  const rejected: Array<{ source: string; reasons: string[] }> = []
  let latestValid: NormalizedEvidenceRecord | null = null
  let latestFailure: NormalizedEvidenceRecord | null = null

  for (const rec of records) {
    if (
      !latestFailure &&
      isRelevantFailureForProjectEnv(rec, expectedProjectId, 'sandbox', currentReleaseId, currentCommitSha)
    ) {
      latestFailure = rec
    }
    const reasons = validateEvidenceForCurrentVersion(rec, {
      expectedProjectId,
      requiredEnv: 'sandbox',
      allowedScopes: ['sandbox_deployed'],
      currentReleaseId,
      requireReleaseId: true,
      currentCommitSha,
      currentBuildDigest,
      requireScreenshots: true,
      requireNonZeroRequired: true,
    })
    if (reasons.length === 0) {
      if (!latestValid) latestValid = rec
    } else {
      rejected.push({ source: rec.source, reasons })
    }
  }

  // Latest failure ALWAYS overrides an older pass!
  if (latestFailure && (!latestValid || latestFailure.sort_ms >= latestValid.sort_ms)) {
    return {
      detected,
      passed: false,
      failed: true,
      latestValid: null,
      records,
      rejected,
    }
  }

  return {
    detected,
    passed: Boolean(latestValid),
    failed: false,
    latestValid,
    records,
    rejected,
  }
}

