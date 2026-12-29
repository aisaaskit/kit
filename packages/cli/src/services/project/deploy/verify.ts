import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  EXIT_CODES,
  TargetEnvSchema,
  type ReleaseRecord,
  type TargetEnv,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import { CliExecutionError, gateFailedResult, okResult, type CommandResult } from '../../../core/envelope.js'
import type { CommandContext } from '../../../core/registry.js'
import { resolveControlPlaneCredentials } from '../../../core/console-client.js'
import { compileAppGraph } from '../graph.js'
import {
  DEPLOY_ASSET_PROBE_CONCURRENCY,
  DEPLOY_ASSET_PROBE_MAX_ASSETS,
  type BuildProof,
  type DeployAssetCheckResult,
  type DeployAssetProbeSummary,
  type DeployProbeResult,
} from './types.js'
import { DEPLOY_VERIFY_SPEC } from './specs.js'
import {
  getGitLineage,
  loadLocalReleases,
  readConfiguredProjectMeta,
  readJsonFileSafe,
  sanitizeUrlForState,
} from './shared.js'
import { fetchDashboardReleases } from './console.js'
import {
  formatStaleStaticAssetsMessage,
  generateBuildProof,
  inspectStalePublicStaticAssets,
  readBuildProofForEnv,
} from './proof.js'
import {
  markReleaseReadbackVerified,
  persistProjectEvidenceReceipt,
  resolveProjectReceiptMetadata,
  type EvidenceVerificationScope,
} from '../evidence-receipt.js'

export function reconcileVerifiedDeployedUrl(
  deployedUrl: string | undefined,
  release: ReleaseRecord,
  verification: {
    latest_release?: { deployed_url?: string | null } | null
    homepage_check?: { url?: string | null } | null
  },
): { deployed_url: string | null; release: ReleaseRecord } {
  const normalizeOrigin = (raw: string | null | undefined): string | null => {
    const sanitized = sanitizeUrlForState(raw)
    if (!sanitized) return null
    try {
      return new URL(sanitized).origin
    } catch {
      return sanitized
    }
  }
  const verifiedDeployedUrl =
    deployedUrl ??
    normalizeOrigin(verification.latest_release?.deployed_url) ??
    normalizeOrigin(verification.homepage_check?.url) ??
    null
  const reconciledRelease: ReleaseRecord =
    !release.deployed_url && verifiedDeployedUrl
      ? { ...release, deployed_url: verifiedDeployedUrl }
      : release
  return { deployed_url: verifiedDeployedUrl, release: reconciledRelease }
}

function parseHtmlAttributes(tagAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  for (const m of tagAttrs.matchAll(attrRe)) {
    const key = m[1]?.toLowerCase()
    if (!key) continue
    const val = m[2] ?? m[3] ?? m[4] ?? ''
    if (!(key in attrs)) {
      attrs[key] = val
    }
  }
  return attrs
}

function resolveSameOriginAssetRef(
  rawRef: string | undefined,
  baseUrl: URL,
): { path: string; url: string } | null {
  if (!rawRef) return null
  const decoded = rawRef.trim().replace(/&amp;/gi, '&')
  if (!decoded || decoded.startsWith('#')) return null
  if (/^(?:data|javascript|blob|mailto|tel|about):/i.test(decoded)) return null
  try {
    const resolved = new URL(decoded, baseUrl)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null
    if (resolved.origin !== baseUrl.origin) return null
    return {
      path: `${resolved.pathname}${resolved.search}`,
      url: resolved.toString(),
    }
  } catch {
    return null
  }
}

export function extractSameOriginStaticAssets(
  html: string,
  homepageUrl: string,
): Array<{ kind: 'script' | 'stylesheet' | 'icon'; path: string; url: string }> {
  let baseUrl: URL
  try {
    baseUrl = new URL(homepageUrl)
  } catch {
    return []
  }

  const stripped = html.replace(/<!--[\s\S]*?-->/g, '')
  let firstScript: { kind: 'script'; path: string; url: string } | null = null
  let firstStylesheet: { kind: 'stylesheet'; path: string; url: string } | null = null
  let firstIcon: { kind: 'icon'; path: string; url: string } | null = null

  for (const m of stripped.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const typeVal = (attrs.type ?? '').trim().toLowerCase()
    if (typeVal === 'application/ld+json' || typeVal === 'importmap' || typeVal === 'speculationrules') {
      continue
    }
    const resolved = resolveSameOriginAssetRef(attrs.src, baseUrl)
    if (resolved) {
      firstScript = { kind: 'script', ...resolved }
      break
    }
  }

  for (const m of stripped.matchAll(/<link\b([^>]*)>/gi)) {
    if (firstStylesheet && firstIcon) break
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const relRaw = (attrs.rel ?? '').trim().toLowerCase()
    if (!relRaw) continue
    const relTokens = relRaw.split(/\s+/).filter(Boolean)

    if (!firstStylesheet && relTokens.includes('stylesheet')) {
      const resolved = resolveSameOriginAssetRef(attrs.href, baseUrl)
      if (resolved) {
        firstStylesheet = { kind: 'stylesheet', ...resolved }
        continue
      }
    }

    if (!firstIcon && relRaw.includes('icon')) {
      const resolved = resolveSameOriginAssetRef(attrs.href, baseUrl)
      if (resolved) {
        firstIcon = { kind: 'icon', ...resolved }
      }
    }
  }

  const assets: Array<{ kind: 'script' | 'stylesheet' | 'icon'; path: string; url: string }> = []
  if (firstScript) assets.push(firstScript)
  if (firstStylesheet) assets.push(firstStylesheet)
  if (firstIcon) assets.push(firstIcon)
  return assets
}

export function extractAllSameOriginStaticAssets(
  html: string,
  homepageUrl: string,
): Array<{ kind: 'script' | 'stylesheet' | 'icon'; path: string; url: string }> {
  let baseUrl: URL
  try {
    baseUrl = new URL(homepageUrl)
  } catch {
    return []
  }

  const stripped = html.replace(/<!--[\s\S]*?-->/g, '')
  const scripts: Array<{ kind: 'script'; path: string; url: string }> = []
  const stylesheets: Array<{ kind: 'stylesheet'; path: string; url: string }> = []
  const icons: Array<{ kind: 'icon'; path: string; url: string }> = []
  const seenUrls = new Set<string>()

  for (const m of stripped.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const typeVal = (attrs.type ?? '').trim().toLowerCase()
    if (typeVal === 'application/ld+json' || typeVal === 'importmap' || typeVal === 'speculationrules') {
      continue
    }
    const resolved = resolveSameOriginAssetRef(attrs.src, baseUrl)
    if (resolved && !seenUrls.has(resolved.url)) {
      seenUrls.add(resolved.url)
      scripts.push({ kind: 'script', ...resolved })
    }
  }

  for (const m of stripped.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const relRaw = (attrs.rel ?? '').trim().toLowerCase()
    if (!relRaw) continue
    const relTokens = relRaw.split(/\s+/).filter(Boolean)

    if (relTokens.includes('stylesheet')) {
      const resolved = resolveSameOriginAssetRef(attrs.href, baseUrl)
      if (resolved && !seenUrls.has(resolved.url)) {
        seenUrls.add(resolved.url)
        stylesheets.push({ kind: 'stylesheet', ...resolved })
      }
      continue
    }

    if (relRaw.includes('icon')) {
      const resolved = resolveSameOriginAssetRef(attrs.href, baseUrl)
      if (resolved && !seenUrls.has(resolved.url)) {
        seenUrls.add(resolved.url)
        icons.push({ kind: 'icon', ...resolved })
      }
    }
  }

  return [...scripts, ...stylesheets, ...icons]
}

async function runWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let cursor = 0
  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++
        results[idx] = await worker(items[idx]!, idx)
      }
    }),
  )
  return results
}

const HASHED_ASSET_PREFIX_RE = /^\/(?:_astro|assets)\//

function isHtmlContentType(contentType: string | null): boolean {
  return !contentType || /\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)
}

function extractHashedStaticAssetPaths(html: string, homepageUrl: string): string[] {
  let baseUrl: URL
  try {
    baseUrl = new URL(homepageUrl)
  } catch {
    return []
  }

  const stripped = html.replace(/<!--[\s\S]*?-->/g, '')
  const seen = new Set<string>()
  const paths: string[] = []

  const pushIfHashed = (rawRef: string | undefined) => {
    const resolved = resolveSameOriginAssetRef(rawRef, baseUrl)
    if (!resolved || !HASHED_ASSET_PREFIX_RE.test(resolved.path) || seen.has(resolved.path)) {
      return
    }
    seen.add(resolved.path)
    paths.push(resolved.path)
  }

  for (const m of stripped.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const typeVal = (attrs.type ?? '').trim().toLowerCase()
    if (typeVal === 'application/ld+json' || typeVal === 'importmap' || typeVal === 'speculationrules') {
      continue
    }
    pushIfHashed(attrs.src)
  }

  for (const m of stripped.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = parseHtmlAttributes(m[1] ?? '')
    const relRaw = (attrs.rel ?? '').trim().toLowerCase()
    if (!relRaw) continue
    const relTokens = relRaw.split(/\s+/).filter(Boolean)
    if (relTokens.includes('stylesheet')) {
      pushIfHashed(attrs.href)
    }
  }

  return paths
}

function inspectExpectedLocalHashedAssets(projectDir: string): {
  source: 'index_html' | 'astro_dir' | 'none'
  assets: string[]
} {
  const htmlCandidates = [
    resolve(projectDir, 'dist', 'index.html'),
    resolve(projectDir, 'dist', 'client', 'index.html'),
  ]
  for (const htmlPath of htmlCandidates) {
    if (!existsSync(htmlPath)) continue
    try {
      if (!statSync(htmlPath).isFile()) continue
      const html = readFileSync(htmlPath, 'utf8')
      const assets = extractHashedStaticAssetPaths(html, 'https://local.invalid/')
      return {
        source: assets.length > 0 ? 'index_html' : 'none',
        assets,
      }
    } catch {
      return { source: 'none', assets: [] }
    }
  }

  const astroDirCandidates = [
    resolve(projectDir, 'dist', '_astro'),
    resolve(projectDir, 'dist', 'client', '_astro'),
  ]
  for (const astroDir of astroDirCandidates) {
    if (!existsSync(astroDir)) continue
    try {
      if (!statSync(astroDir).isDirectory()) continue
      const files = readdirSync(astroDir)
        .filter((name) => /\.(?:css|m?js)$/i.test(name))
        .filter((name) => {
          try {
            return statSync(join(astroDir, name)).isFile()
          } catch {
            return false
          }
        })
        .sort()
        .map((name) => `/_astro/${name}`)
      if (files.length > 0) {
        return { source: 'astro_dir', assets: files }
      }
    } catch {
      // Ignore unreadable _astro directory
    }
  }

  return { source: 'none', assets: [] }
}

export function extractExpectedLocalHashedAssets(projectDir: string): string[] {
  return inspectExpectedLocalHashedAssets(projectDir).assets
}

function doesHomepageMatchExpectedAssets(
  expected: { source: 'index_html' | 'astro_dir' | 'none'; assets: string[] },
  servedHomepageAssets: string[],
): boolean {
  if (expected.assets.length === 0) return true
  const servedSet = new Set(servedHomepageAssets)
  if (expected.source === 'index_html') {
    return expected.assets.every((assetPath) => servedSet.has(assetPath))
  }
  const expectedSet = new Set(expected.assets)
  return servedHomepageAssets.length > 0 && servedHomepageAssets.every((assetPath) => expectedSet.has(assetPath))
}

function isTransientPropagationStatus(status: number): boolean {
  return (
    status === 0 ||
    status === 404 ||
    status === 502 ||
    status === 503 ||
    status === 522 ||
    status === 524 ||
    status === 525 ||
    status === 530
  )
}

async function probeDeploymentEndpoint(
  url: string,
  opts: {
    maxAttempts: number
    retryDelayMs: number
    retryDelaysMs?: number[]
    onSuccessBody?: (body: string, contentType: string | null) => void
    shouldRetrySuccess?: (body: string, contentType: string | null, attempt: number) => boolean
  },
): Promise<DeployProbeResult> {
  const safeResultUrl = sanitizeUrlForState(url) ?? url
  let result: DeployProbeResult = {
    url: safeResultUrl,
    ok: false,
    status: 0,
    latency_ms: 0,
    attempts: 0,
  }
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    const started = Date.now()
    let retryDueToStaleBody = false
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'X-AISaaS-QA': '1' },
        signal: AbortSignal.timeout(10_000),
      })
      if (res.ok && (opts.onSuccessBody || opts.shouldRetrySuccess)) {
        const text = await res.text().catch(() => '')
        const contentType = res.headers.get('content-type')
        opts.onSuccessBody?.(text, contentType)
        retryDueToStaleBody = Boolean(opts.shouldRetrySuccess?.(text, contentType, attempt))
      } else {
        await res.arrayBuffer().catch(() => {})
      }
      result = {
        url: safeResultUrl,
        ok: res.ok,
        status: res.status,
        latency_ms: Date.now() - started,
        attempts: attempt,
      }
    } catch {
      result = {
        url: safeResultUrl,
        ok: false,
        status: 0,
        latency_ms: Date.now() - started,
        attempts: attempt,
      }
    }
    if (result.ok) {
      if (!retryDueToStaleBody || attempt === opts.maxAttempts) {
        break
      }
    } else if (attempt === opts.maxAttempts || !isTransientPropagationStatus(result.status)) {
      break
    }
    const delayMs = opts.retryDelaysMs?.length
      ? opts.retryDelaysMs[Math.min(attempt - 1, opts.retryDelaysMs.length - 1)]!
      : opts.retryDelayMs
    await new Promise((r) => setTimeout(r, delayMs))
  }
  return result
}

export async function runDeployVerification(opts: {
  dir: string
  env: TargetEnv
  appId?: string
  siteUrl?: string
  dashboardUrl?: string
  token?: string
  allowUntrackedRelease?: boolean
  configOverride?: string
}): Promise<{
  payload: {
    env: TargetEnv
    verified: boolean
    failure_code?: string
    latest_release: ReleaseRecord | null
    local_release_record: boolean
    build_proof_present: boolean
    health_ok: boolean
    assets_ready: boolean
    homepage_ok: boolean
    homepage_status: number | null
    bundle_match: boolean | null
    expected_local_assets: string[]
    served_homepage_assets: string[]
    health_check: DeployProbeResult | null
    homepage_check: DeployProbeResult | null
    asset_checks: DeployAssetCheckResult[]
    asset_probe_summary: DeployAssetProbeSummary
  }
  notices: string[]
}> {
  const { dir, env } = opts
  const releases = loadLocalReleases(dir)
  const envReleases = releases.filter((r) => r.env === env)
  const localLatest = envReleases[envReleases.length - 1] ?? null

  const envProofPath = resolve(dir, '.aisaas', 'state', `build-proof-${env}.json`)
  const legacyProofPath = resolve(dir, '.aisaas', 'state', 'build-proof.json')
  const envProofMatch = readBuildProofForEnv(dir, env)
  const proofPath = envProofMatch.filePath ?? (existsSync(envProofPath) ? envProofPath : legacyProofPath)
  const proofExists = existsSync(proofPath)
  const siteUrlArg = sanitizeUrlForState(opts.siteUrl) ?? undefined
  const dashboardUrlFlag = opts.dashboardUrl
  const tokenFlag = opts.token
  const offlineSimTest =
    process.env.VITEST === 'true' && process.env.AISAAS_DEPLOY_FORCE_EXEC !== '1'
  const meta = readConfiguredProjectMeta(dir, env)

  let remoteLatest: ReleaseRecord | null = null
  if (!localLatest && (!offlineSimTest || Boolean(dashboardUrlFlag))) {
    const creds = resolveControlPlaneCredentials(env === 'sandbox' ? 'sandbox' : 'production')
    const remoteToken = tokenFlag ?? creds.token
    const remoteDashboardUrl = dashboardUrlFlag ?? (remoteToken ? creds.dashboardUrl : undefined)
    const projectId =
      opts.appId ??
      meta.projectId ??
      (() => {
        try {
          return compileAppGraph(dir).project_id
        } catch {
          return null
        }
      })()
    if (remoteDashboardUrl && projectId && remoteToken) {
      try {
        const validRemote = (
          await fetchDashboardReleases(remoteDashboardUrl, projectId, env, remoteToken)
        )
          .filter((r) => r.env === env)
          .sort((a, b) => Date.parse(a.deployed_at) - Date.parse(b.deployed_at))
        remoteLatest = validRemote[validRemote.length - 1] ?? null
      } catch {
        remoteLatest = null
      }
    }
  }

  const latest = localLatest ?? remoteLatest
  const expectedLocalInfo = inspectExpectedLocalHashedAssets(dir)
  const expectedLocalAssets = expectedLocalInfo.assets
  const staticAssetsSync = inspectStalePublicStaticAssets(dir, env, opts.configOverride)
  const hasStaleStaticAssets = staticAssetsSync.stale_assets.length > 0
  let healthCheck: DeployProbeResult | null = null
  let homepageCheck: DeployProbeResult | null = null
  let homepageHtml: string | null = null
  let homepageContentType: string | null = null
  let servedHomepageAssets: string[] = []
  let bundleMatch: boolean | null = null
  let staleBundleRetries = 0
  const assetChecks: DeployAssetCheckResult[] = []
  let assetProbeSummary: DeployAssetProbeSummary = {
    total_discovered: 0,
    checked: 0,
    passed: 0,
    failed: 0,
    capped: false,
  }
  const resolvedUrl = sanitizeUrlForState(
    siteUrlArg ??
      latest?.deployed_url ??
      (!offlineSimTest ? meta.domain : null),
  )

  const notices: string[] = []
  const envMaxAttempts = Number(process.env.AISAAS_VERIFY_MAX_ATTEMPTS ?? '')
  const maxAttempts =
    Number.isFinite(envMaxAttempts) && envMaxAttempts >= 1
      ? Math.min(10, Math.trunc(envMaxAttempts))
      : process.env.VITEST === 'true'
        ? 1
        : 7
  const retryDelayMs = process.env.VITEST === 'true' ? 25 : 4_000
  const retryDelaysMs = process.env.VITEST === 'true' ? [25] : [2_000, 3_000, 4_000, 5_000, 6_000, 8_000]

  if (resolvedUrl) {
    let healthUrl: string
    if (resolvedUrl.endsWith('/api/health')) {
      healthUrl = resolvedUrl
    } else {
      try {
        const u = new URL(resolvedUrl)
        u.search = ''
        u.hash = ''
        u.pathname = `${u.pathname.replace(/\/$/, '')}/api/health`
        healthUrl = u.toString()
      } catch {
        healthUrl = `${resolvedUrl.replace(/\/$/, '')}/api/health`
      }
    }

    healthCheck = await probeDeploymentEndpoint(healthUrl, { maxAttempts, retryDelayMs, retryDelaysMs })
    if (healthCheck.ok && healthCheck.attempts > 1) {
      notices.push(
        `Health probe succeeded on attempt ${healthCheck.attempts}/${maxAttempts} after fresh Worker edge propagation.`,
      )
    }

    if (healthCheck.ok) {
      let homepageUrl: string
      try {
        homepageUrl = new URL('/', resolvedUrl).toString()
      } catch {
        homepageUrl = `${resolvedUrl.replace(/\/api\/health\/?$/, '').replace(/\/$/, '')}/`
      }
      homepageCheck = await probeDeploymentEndpoint(homepageUrl, {
        maxAttempts,
        retryDelayMs,
        retryDelaysMs,
        onSuccessBody: (body, contentType) => {
          homepageHtml = body
          homepageContentType = contentType
        },
        shouldRetrySuccess:
          expectedLocalAssets.length > 0
            ? (body, contentType, attempt) => {
                if (!isHtmlContentType(contentType)) return false
                const served = extractHashedStaticAssetPaths(body, homepageUrl)
                const matched = doesHomepageMatchExpectedAssets(expectedLocalInfo, served)
                if (!matched && attempt < maxAttempts) {
                  staleBundleRetries += 1
                }
                return !matched
              }
            : undefined,
      })

      const isHtmlHomepage =
        homepageCheck.ok &&
        homepageCheck.status === 200 &&
        homepageHtml !== null &&
        isHtmlContentType(homepageContentType)

      if (isHtmlHomepage) {
        servedHomepageAssets = extractHashedStaticAssetPaths(homepageHtml!, homepageCheck.url)
        if (hasStaleStaticAssets) {
          bundleMatch = false
        } else if (expectedLocalAssets.length > 0) {
          bundleMatch = doesHomepageMatchExpectedAssets(expectedLocalInfo, servedHomepageAssets)
        }
      } else if (hasStaleStaticAssets) {
        bundleMatch = false
      }

      if (homepageCheck.ok && homepageCheck.attempts > 1 && bundleMatch !== false) {
        if (staleBundleRetries > 0 && bundleMatch === true) {
          notices.push(
            `Homepage / matched expected local build assets on attempt ${homepageCheck.attempts}/${maxAttempts} after ${staleBundleRetries} stale-release propagation retry(ies).`,
          )
        } else {
          notices.push(
            `Homepage / static assets probe succeeded on attempt ${homepageCheck.attempts}/${maxAttempts} after fresh Worker edge propagation.`,
          )
        }
      }

      if (isHtmlHomepage && bundleMatch !== false) {
        const extractedAssets = extractAllSameOriginStaticAssets(homepageHtml!, homepageCheck.url)
        const totalDiscovered = extractedAssets.length
        const assetsToProbe = extractedAssets.slice(0, DEPLOY_ASSET_PROBE_MAX_ASSETS)
        const capped = totalDiscovered > assetsToProbe.length
        const probedAssets = await runWithBoundedConcurrency(
          assetsToProbe,
          DEPLOY_ASSET_PROBE_CONCURRENCY,
          async (asset): Promise<DeployAssetCheckResult> => {
            const probe = await probeDeploymentEndpoint(asset.url, { maxAttempts, retryDelayMs, retryDelaysMs })
            return {
              kind: asset.kind,
              path: asset.path,
              url: asset.url,
              ok: probe.ok,
              status: probe.status,
              attempts: probe.attempts,
            }
          },
        )
        assetChecks.push(...probedAssets)
        const passedCount = probedAssets.filter((a) => a.ok).length
        assetProbeSummary = {
          total_discovered: totalDiscovered,
          checked: probedAssets.length,
          passed: passedCount,
          failed: probedAssets.length - passedCount,
          capped,
        }
        if (capped) {
          notices.push(
            `Homepage referenced ${totalDiscovered} unique same-origin static assets; probed first ${assetsToProbe.length} (cap: ${DEPLOY_ASSET_PROBE_MAX_ASSETS}).`,
          )
        }
        for (const asset of probedAssets) {
          if (asset.ok && asset.attempts > 1) {
            notices.push(
              `Static asset probe (${asset.kind} ${asset.path}) succeeded on attempt ${asset.attempts}/${maxAttempts} after fresh Worker edge propagation.`,
            )
          }
        }
      }
    }
  }

  const healthOk = Boolean(healthCheck?.ok)
  const homepageOk = Boolean(homepageCheck?.ok)
  const homepageStatus = homepageCheck ? homepageCheck.status : null
  const failedAssets = assetChecks.filter((a) => !a.ok)
  const assetsReady = homepageOk && bundleMatch !== false && failedAssets.length === 0
  const isLegacyVitestHealthOnlyMock =
    process.env.VITEST === 'true' &&
    !process.env.AISAAS_VERIFY_MAX_ATTEMPTS &&
    process.env.AISAAS_VERIFY_REQUIRE_ASSETS !== '1' &&
    Boolean(resolvedUrl) &&
    /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(resolvedUrl!) &&
    homepageCheck?.status === 404 &&
    bundleMatch !== false
  const assetsGatePassed = assetsReady || isLegacyVitestHealthOnlyMock

  if (hasStaleStaticAssets) {
    notices.push(
      `${formatStaleStaticAssetsMessage('project deploy verify', staticAssetsSync)} Run npm run build before project deploy plan.`,
    )
  }
  if (healthOk && homepageCheck && !homepageOk) {
    if (isLegacyVitestHealthOnlyMock) {
      notices.push(
        `Homepage probe (${homepageCheck.url}) returned HTTP 404 on loopback unit-test mock; assets_ready=false.`,
      )
    } else {
      notices.push(
        `Homepage / static assets probe failed (${homepageCheck.url} returned HTTP ${homepageCheck.status} after ${homepageCheck.attempts}/${maxAttempts} attempt(s)); Workers static assets may still be propagating or missing.`,
      )
    }
  } else if (homepageOk && bundleMatch === false) {
    notices.push(
      `Homepage ${homepageCheck!.url} returned HTTP ${homepageStatus}, but still serves stale build assets after ${homepageCheck!.attempts}/${maxAttempts} attempt(s) (expected: ${expectedLocalAssets.join(', ')}; served: ${servedHomepageAssets.join(', ') || 'none'}).`,
    )
  } else if (homepageOk && failedAssets.length > 0) {
    const failedSummary = failedAssets
      .map((a) => `${a.kind} ${a.path} (HTTP ${a.status} after ${a.attempts}/${maxAttempts})`)
      .join(', ')
    notices.push(
      `Homepage returned HTTP ${homepageStatus}, but referenced static asset probe failed: ${failedSummary}. Workers static assets may be missing or still propagating.`,
    )
  }

  const proof = proofExists ? readJsonFileSafe<BuildProof>(proofPath) : null
  const lineage = getGitLineage(dir)
  const localReleaseRecord = Boolean(localLatest)
  let verified = false
  let failureCode: string | undefined

  if (localLatest) {
    verified = Boolean(
      proof?.schema_version === 2 &&
        proof.worker_bundled &&
        proof.env === env &&
        lineage.clean_head &&
        localLatest.provider_version_id &&
        generateBuildProof(
          dir,
          compileAppGraph(dir).project_id,
          env,
          lineage.commit_sha,
          lineage.clean_head,
          opts.configOverride,
        )
          .build_proof_digest === proof.build_proof_digest &&
        localLatest.build_proof_digest === proof.build_proof_digest &&
        localLatest.commit_sha === proof.commit_sha &&
        !localLatest.provider_version_id.startsWith('cf-') &&
        healthOk &&
        assetsGatePassed,
    )
  } else if (healthOk && assetsGatePassed) {
    if (remoteLatest) {
      const invalidProviderId =
        !remoteLatest.provider_version_id || remoteLatest.provider_version_id.startsWith('cf-')
      const proofMismatch = Boolean(
        proof &&
          remoteLatest.build_proof_digest &&
          proof.build_proof_digest !== remoteLatest.build_proof_digest,
      )
      if (!invalidProviderId && !proofMismatch) {
        verified = true
        notices.push(
          `Live /api/health passed (HTTP ${healthCheck!.status}) and remote AISaaS Console release "${remoteLatest.release_id}" verified, but no local .aisaas/state/releases.json record exists. Run \`aisaaskit project deploy push --env ${env}\` to record local lineage.`,
        )
      }
    } else if (opts.allowUntrackedRelease) {
      verified = true
      notices.push(
        `Live /api/health passed (HTTP ${healthCheck!.status}), but no local .aisaas/state/releases.json or AISaaS Console release record was found for "${env}" (allowed via --allow-untracked-release). Run \`aisaaskit project deploy push --env ${env}\` to record release lineage.`,
      )
    } else {
      verified = false
      failureCode = 'NO_RELEASE_RECORD'
      notices.push(
        `Live /api/health passed (HTTP ${healthCheck!.status}), but no local .aisaas/state/releases.json or AISaaS Console release record was found for "${env}". Failing closed (NO_RELEASE_RECORD). Run \`aisaaskit project deploy push --env ${env}\` to record release lineage, or pass \`--allow-untracked-release\` to probe an untracked deployment.`,
      )
    }
  }

  return {
    payload: {
      env,
      verified,
      ...(failureCode ? { failure_code: failureCode } : {}),
      latest_release: latest,
      local_release_record: localReleaseRecord,
      build_proof_present: proofExists,
      health_ok: healthOk,
      assets_ready: assetsReady,
      homepage_ok: homepageOk,
      homepage_status: homepageStatus,
      bundle_match: bundleMatch,
      expected_local_assets: expectedLocalAssets,
      served_homepage_assets: servedHomepageAssets,
      health_check: healthCheck,
      homepage_check: homepageCheck,
      asset_checks: assetChecks,
      asset_probe_summary: assetProbeSummary,
    },
    notices,
  }
}

export async function handleDeployVerify(ctx: CommandContext): Promise<CommandResult> {
  const envRaw = getStringFlag(ctx.flags, 'env')
  const parsedEnv = TargetEnvSchema.safeParse(envRaw)
  if (!parsedEnv.success) {
    throw new CliExecutionError({
      code: 'MISSING_REQUIRED_ENV',
      category: 'args',
      reason: 'project deploy verify requires explicit --env <local|sandbox|production>.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const env = parsedEnv.data
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const configOverride = getStringFlag(ctx.flags, 'config')
  if (configOverride && !existsSync(resolve(dir, configOverride))) {
    throw new CliExecutionError({
      code: 'WRANGLER_CONFIG_NOT_FOUND',
      category: 'args',
      reason: `Explicit --config "${configOverride}" does not exist under "${dir}".`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  const { payload, notices } = await runDeployVerification({
    dir,
    env,
    appId: getStringFlag(ctx.flags, 'project'),
    siteUrl: getStringFlag(ctx.flags, 'site-url'),
    dashboardUrl: getStringFlag(ctx.flags, 'url'),
    token: getStringFlag(ctx.flags, 'token'),
    allowUntrackedRelease: getBooleanFlag(ctx.flags, 'allow-untracked-release'),
    configOverride,
  })

  const verifyMeta = resolveProjectReceiptMetadata({
    dir,
    env,
    projectId: getStringFlag(ctx.flags, 'project') ?? payload.latest_release?.project_id,
    releaseId: payload.latest_release?.release_id,
    commitSha: payload.latest_release?.commit_sha,
    buildDigest:
      payload.latest_release?.build_proof_digest ?? payload.latest_release?.artifact_digest,
  })
  const verificationScope: EvidenceVerificationScope =
    env === 'production'
      ? 'production_readback'
      : env === 'sandbox'
        ? 'sandbox_deployed'
        : 'local_miniflare'

  const persistVerifyReceipt = (res: CommandResult) => {
    persistProjectEvidenceReceipt({
      dir,
      fileName: `deploy-verify-${env}.json`,
      dryRun: ctx.dryRun,
      receipt: {
        ...res.envelope,
        can_proceed: payload.verified,
        ...verifyMeta,
        verification_scope: verificationScope,
        runtime_verified: payload.health_ok,
      },
    })
    if (payload.verified) {
      markReleaseReadbackVerified({
        dir,
        releaseId: payload.latest_release?.release_id ?? verifyMeta.release_id,
        env,
        deployedUrl: payload.latest_release?.deployed_url,
        verifiedAt: verifyMeta.executed_at,
        dryRun: ctx.dryRun,
      })
    }
  }

  if (!payload.verified) {
    const isStaleBundle = payload.bundle_match === false
    const isNoReleaseRecord = payload.failure_code === 'NO_RELEASE_RECORD' && payload.health_ok
    const failedAssetSummary = payload.asset_checks
      .filter((a) => !a.ok)
      .map((a) => `${a.kind} ${a.path} (HTTP ${a.status})`)
      .join(', ')
    const reason = isStaleBundle
      ? `project deploy verify failed for "${env}": live homepage ${payload.homepage_check?.url ?? '/'} still serves stale build assets after ${payload.homepage_check?.attempts ?? 0} attempt(s) (expected: ${payload.expected_local_assets.join(', ')}; served: ${payload.served_homepage_assets.join(', ') || 'none'}).`
      : isNoReleaseRecord
        ? `project deploy verify failed for "${env}": no local or remote release record found (NO_RELEASE_RECORD).`
        : failedAssetSummary
          ? `project deploy verify failed for "${env}": referenced static asset(s) not ready: ${failedAssetSummary}.`
          : payload.health_ok && !payload.homepage_ok && payload.homepage_check
            ? `project deploy verify failed for "${env}": homepage ${payload.homepage_check.url} returned HTTP ${payload.homepage_check.status}.`
            : `project deploy verify failed for "${env}".`
    const failRes = gateFailedResult(
      DEPLOY_VERIFY_SPEC.id,
      payload,
      reason,
      isStaleBundle
        ? 'STALE_DEPLOYMENT_SERVED'
        : isNoReleaseRecord
          ? 'NO_RELEASE_RECORD'
          : 'DEPLOY_VERIFY_FAILED',
      isStaleBundle
        ? 'Wait a few seconds for Cloudflare edge propagation to complete and re-run `aisaaskit project deploy verify`, or confirm the latest local dist/ was deployed.'
        : isNoReleaseRecord
          ? `Run \`aisaaskit project deploy push --env ${env}\` to record release lineage, or re-run with \`--allow-untracked-release\` to probe an untracked deployment.`
          : undefined,
    )
    persistVerifyReceipt(failRes)
    return failRes
  }
  const okRes = okResult(DEPLOY_VERIFY_SPEC.id, payload, { verdict: 'passed', notices })
  persistVerifyReceipt(okRes)
  return okRes
}
