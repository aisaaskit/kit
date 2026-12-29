import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  resolveVaultCredentials,
  type VaultResolveResponse,
} from '../../core/credential-vault.js'
import type { ConsoleTargetEnv, ResolveConsoleConnectionOptions } from '../../core/console-client.js'
import { CLI_VERSION } from '../../core/constants.js'
import {
  inspectHtmlSeoGeo2026Signals,
  inspectLlmsTxtContent,
  inspectRobotsAiCrawlerPolicy,
} from '../project/seo-audit.js'

// IndexNow protocol allows 8..128 characters from [a-zA-Z0-9-]
const INDEXNOW_KEY_FILE_RE = /^([a-zA-Z0-9-]{8,128})\.txt$/
const NON_INDEXNOW_TXT_FILES = new Set([
  'robots.txt',
  'ads.txt',
  'app-ads.txt',
  'llms.txt',
  'humans.txt',
  'security.txt',
  'sellers.txt',
  'license.txt',
  'readme.txt',
])

const SITEMAP_MAX_CHILD_SITEMAPS = 50
const SITEMAP_MAX_TOTAL_URLS = 50_000
const SITEMAP_MAX_BYTES = 10 * 1024 * 1024
const INDEXNOW_BATCH_SIZE = 10_000
const BING_SUBMIT_BATCH_SIZE = 500

export function normalizeDomainHost(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const parsed = /^https?:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`https://${trimmed}`)
    return parsed.host.toLowerCase()
  } catch {
    return trimmed
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .trim()
      .toLowerCase()
  }
}

export function detectIndexNowKeyInDirs(
  dirs: readonly string[],
): { key: string; filePath: string } | null {
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue
    let entries: string[]
    try {
      entries = readdirSync(dir).sort()
    } catch {
      continue
    }
    for (const entry of entries) {
      if (NON_INDEXNOW_TXT_FILES.has(entry.toLowerCase())) continue
      const m = INDEXNOW_KEY_FILE_RE.exec(entry)
      if (!m) continue
      const expectedKey = m[1]
      const fullPath = resolve(dir, entry)
      try {
        const content = readFileSync(fullPath, 'utf8').trim()
        if (content === expectedKey || content.toLowerCase() === expectedKey.toLowerCase()) {
          return { key: content, filePath: fullPath }
        }
      } catch {
        // ignore unreadable candidate
      }
    }
  }
  return null
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

function unwrapXmlCdata(raw: string): string {
  const trimmed = raw.trim()
  const cdataMatch = /^<!\[CDATA\[([\s\S]*?)\]\]>$/i.exec(trimmed)
  return cdataMatch ? cdataMatch[1]!.trim() : trimmed
}

function extractXmlLoc(raw: string): string {
  return decodeXmlEntities(unwrapXmlCdata(raw)).trim()
}

export function parseSitemapXmlUrls(xml: string): { urls: string[]; childSitemaps: string[] } {
  const urls: string[] = []
  const childSitemaps: string[] = []
  const isIndex = /<sitemapindex\b/i.test(xml)

  if (isIndex) {
    const sitemapRe = /<sitemap\b[\s\S]*?<loc\b[^>]*>([\s\S]*?)<\/loc>[\s\S]*?<\/sitemap>/gi
    for (const m of xml.matchAll(sitemapRe)) {
      const loc = extractXmlLoc(m[1])
      if (/^https?:\/\//i.test(loc)) childSitemaps.push(loc)
    }
  } else {
    const urlBlockRe = /<url\b[\s\S]*?<loc\b[^>]*>([\s\S]*?)<\/loc>[\s\S]*?<\/url>/gi
    for (const m of xml.matchAll(urlBlockRe)) {
      const loc = extractXmlLoc(m[1])
      if (/^https?:\/\//i.test(loc)) urls.push(loc)
    }
    if (urls.length === 0) {
      const locRe = /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi
      for (const m of xml.matchAll(locRe)) {
        const loc = extractXmlLoc(m[1])
        if (/^https?:\/\//i.test(loc)) urls.push(loc)
      }
    }
  }

  return { urls, childSitemaps }
}

export interface FetchSitemapOptions {
  maxDepth?: number
  maxChildSitemaps?: number
  maxTotalUrls?: number
  maxBytesPerSitemap?: number
}

export async function fetchSitemapUrls(
  sitemapUrl: string,
  fetchImpl: typeof fetch = fetch,
  maxDepthOrOpts: number | FetchSitemapOptions = 2,
): Promise<string[]> {
  const opts: FetchSitemapOptions =
    typeof maxDepthOrOpts === 'number' ? { maxDepth: maxDepthOrOpts } : maxDepthOrOpts
  const maxDepth = opts.maxDepth ?? 2
  const maxChildSitemaps = opts.maxChildSitemaps ?? SITEMAP_MAX_CHILD_SITEMAPS
  const maxTotalUrls = opts.maxTotalUrls ?? SITEMAP_MAX_TOTAL_URLS
  const maxBytesPerSitemap = opts.maxBytesPerSitemap ?? SITEMAP_MAX_BYTES

  const rootHost = normalizeDomainHost(sitemapUrl)
  const seenUrls = new Set<string>()
  const visitedSitemaps = new Set<string>()
  const ordered: string[] = []
  let childSitemapsFetched = 0

  const crawl = async (targetUrl: string, depth: number): Promise<void> => {
    if (depth > maxDepth || visitedSitemaps.has(targetUrl) || ordered.length >= maxTotalUrls) return
    if (depth > 0) {
      if (childSitemapsFetched >= maxChildSitemaps) return
      const childHost = normalizeDomainHost(targetUrl)
      if (rootHost && childHost && childHost !== rootHost) return
      childSitemapsFetched++
    }
    visitedSitemaps.add(targetUrl)
    const res = await fetchImpl(targetUrl, {
      headers: {
        Accept: 'application/xml, text/xml, */*',
        'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
      },
      signal: AbortSignal.timeout(12_000),
    })
    if (!res.ok) {
      throw new Error(`Sitemap ${targetUrl} returned HTTP ${res.status}`)
    }
    const contentLengthHeader = res.headers.get('content-length')
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader)
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytesPerSitemap) {
        throw new Error(
          `Sitemap ${targetUrl} exceeds max byte limit (${declaredBytes} > ${maxBytesPerSitemap} bytes)`,
        )
      }
    }
    const xml = await res.text()
    if (Buffer.byteLength(xml, 'utf8') > maxBytesPerSitemap) {
      throw new Error(
        `Sitemap ${targetUrl} exceeds max byte limit (${Buffer.byteLength(xml, 'utf8')} > ${maxBytesPerSitemap} bytes)`,
      )
    }
    const parsed = parseSitemapXmlUrls(xml)
    for (const u of parsed.urls) {
      if (ordered.length >= maxTotalUrls) break
      if (!seenUrls.has(u)) {
        seenUrls.add(u)
        ordered.push(u)
      }
    }
    for (const child of parsed.childSitemaps) {
      if (ordered.length >= maxTotalUrls || childSitemapsFetched >= maxChildSitemaps) break
      await crawl(child, depth + 1)
    }
  }

  await crawl(sitemapUrl, 0)
  return ordered
}

export function sanitizeBingErrorMessage(raw: string): string {
  return raw.replace(/(apikey=)[^&\s"'<>]+/gi, '$1***')
}

export function isBingQuotaExceeded(status: number, bodyText: string): boolean {
  if (status === 429) return true
  if (status >= 200 && status < 300) return false
  return /(?:quota|daily\s*limit|exhausted|too\s*many\s*requests|errorcode["']?\s*:\s*2\b)/i.test(
    bodyText,
  )
}

export interface IndexNowPushInput {
  domain?: string
  key?: string
  keyLocation?: string
  publicDirs?: string[]
  sitemapUrl?: string
  urls?: string[]
  withBing?: boolean
  dryRun?: boolean
  env?: ConsoleTargetEnv
  consoleOpts?: ResolveConsoleConnectionOptions
}

export interface IndexNowPushDeps {
  fetchImpl?: typeof fetch
  resolveVaultImpl?: (opts: {
    keys?: string[]
    env?: ConsoleTargetEnv
    consoleOpts?: ResolveConsoleConnectionOptions
    fetchImpl?: typeof fetch
  }) => Promise<VaultResolveResponse | null>
  envMap?: Record<string, string | undefined>
}

export interface IndexNowPushResult {
  dry_run: boolean
  domain: string
  host: string
  key_source: 'flag' | 'public_dir_autodetect' | 'env' | 'dry_run_placeholder'
  key_file?: string
  key_location: string
  sitemap_url: string | null
  url_count: number
  urls: string[]
  indexnow: {
    attempted: boolean
    submitted: boolean
    dry_run: boolean
    endpoint: string
    http_status?: number
    error?: string
  }
  bing: {
    enabled: boolean
    attempted: boolean
    method: 'SubmitUrlBatch' | 'SubmitFeed' | 'none'
    fallback_used: boolean
    submitted: boolean
    dry_run: boolean
    vault_source?: 'database' | 'env_secret' | 'env_fallback' | 'missing'
    http_status?: number
    quota_exceeded?: boolean
    feed_url?: string
    error?: string
  }
}

export async function executeIndexNowPush(
  input: IndexNowPushInput,
  deps: IndexNowPushDeps = {},
): Promise<IndexNowPushResult> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const resolveVaultImpl = deps.resolveVaultImpl ?? resolveVaultCredentials
  const envMap = deps.envMap ?? process.env
  const dryRun = Boolean(input.dryRun)
  const targetEnv: ConsoleTargetEnv = input.env ?? 'production'

  const collectedUrls: string[] = []
  const seenUrls = new Set<string>()
  const pushUniqueUrl = (raw: string) => {
    let parsed: URL
    try {
      parsed = new URL(raw.trim())
    } catch {
      throw new Error(`Invalid URL: "${raw}"`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported URL protocol: "${raw}" (expected http:// or https://)`)
    }
    const normalized = parsed.toString()
    if (!seenUrls.has(normalized)) {
      seenUrls.add(normalized)
      collectedUrls.push(normalized)
    }
  }

  for (const raw of input.urls ?? []) {
    if (raw.trim()) pushUniqueUrl(raw)
  }

  const explicitSitemapUrl = input.sitemapUrl?.trim() || null
  if (explicitSitemapUrl) {
    const sitemapUrls = await fetchSitemapUrls(explicitSitemapUrl, fetchImpl)
    for (const u of sitemapUrls) {
      pushUniqueUrl(u)
    }
  }

  if (collectedUrls.length === 0) {
    throw new Error('No URLs to submit. Pass --urls <u1,u2,...> and/or --sitemap <https://domain/sitemap.xml>.')
  }

  const firstHost = new URL(collectedUrls[0]).host.toLowerCase()
  const domain = input.domain ? normalizeDomainHost(input.domain) : firstHost
  if (!domain) {
    throw new Error('Unable to determine target --domain from arguments or URLs.')
  }

  for (const u of collectedUrls) {
    const uHost = new URL(u).host.toLowerCase()
    if (uHost !== domain) {
      throw new Error(`URL host mismatch: expected "${domain}", found "${uHost}" in "${u}".`)
    }
  }

  let resolvedKey = (input.key ?? '').trim()
  let keySource: IndexNowPushResult['key_source'] = 'flag'
  let keyFile: string | undefined

  if (!resolvedKey) {
    const detected = detectIndexNowKeyInDirs(input.publicDirs ?? [])
    if (detected) {
      resolvedKey = detected.key
      keySource = 'public_dir_autodetect'
      keyFile = detected.filePath
    }
  }
  if (!resolvedKey && envMap.INDEXNOW_KEY?.trim()) {
    resolvedKey = envMap.INDEXNOW_KEY.trim()
    keySource = 'env'
  }
  if (!resolvedKey) {
    if (dryRun) {
      resolvedKey = '00000000000000000000000000000000'
      keySource = 'dry_run_placeholder'
    } else {
      throw new Error(
        'IndexNow key not found. Pass --key <hex>, ensure a 32-char hex <key>.txt exists under --public-dir, or set INDEXNOW_KEY.',
      )
    }
  }

  const keyLocation = input.keyLocation?.trim() || `https://${domain}/${resolvedKey}.txt`
  const indexNowEndpoint = 'https://api.indexnow.org/indexnow'
  const effectiveFeedUrl = explicitSitemapUrl || `https://${domain}/sitemap.xml`

  // 1. IndexNow push (chunked at protocol max 10,000 URLs per POST)
  const indexNowResult: IndexNowPushResult['indexnow'] = {
    attempted: !dryRun,
    submitted: false,
    dry_run: dryRun,
    endpoint: indexNowEndpoint,
  }

  if (!dryRun) {
    try {
      let allSucceeded = true
      for (let i = 0; i < collectedUrls.length; i += INDEXNOW_BATCH_SIZE) {
        const chunk = collectedUrls.slice(i, i + INDEXNOW_BATCH_SIZE)
        const res = await fetchImpl(indexNowEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
          },
          body: JSON.stringify({
            host: domain,
            key: resolvedKey,
            keyLocation,
            urlList: chunk,
          }),
          signal: AbortSignal.timeout(15_000),
        })
        indexNowResult.http_status = res.status
        if (res.status !== 200 && res.status !== 202) {
          const errText = await res.text().catch(() => '')
          indexNowResult.error = `IndexNow HTTP ${res.status}: ${errText.slice(0, 180)}`
          allSucceeded = false
          break
        }
      }
      indexNowResult.submitted = allSucceeded
    } catch (err) {
      indexNowResult.error = err instanceof Error ? err.message : String(err)
    }
  }

  // 2. Optional Bing Webmaster push (Console DB Vault first; SubmitUrlBatch -> SubmitFeed fallback)
  const bingResult: IndexNowPushResult['bing'] = {
    enabled: Boolean(input.withBing),
    attempted: false,
    method: 'none',
    fallback_used: false,
    submitted: false,
    dry_run: dryRun,
  }

  if (input.withBing) {
    if (dryRun) {
      bingResult.method = 'SubmitUrlBatch'
      bingResult.feed_url = effectiveFeedUrl
      const vaultCheck = await resolveVaultImpl({
        keys: ['bing_api_key'],
        env: targetEnv,
        consoleOpts: input.consoleOpts,
        fetchImpl,
      }).catch(() => null)
      const cred = vaultCheck?.credentials?.bing_api_key
      const hasVaultKey = Boolean(cred?.payload?.value || vaultCheck?.env_vars?.BING_API_KEY)
      bingResult.vault_source = hasVaultKey
        ? cred?.source ?? 'database'
        : envMap.BING_API_KEY?.trim()
          ? 'env_fallback'
          : 'missing'
    } else {
      bingResult.attempted = true
      let bingApiKey = ''
      let vaultSource: IndexNowPushResult['bing']['vault_source'] = 'missing'

      const vaultRes = await resolveVaultImpl({
        keys: ['bing_api_key'],
        env: targetEnv,
        consoleOpts: input.consoleOpts,
        fetchImpl,
      }).catch(() => null)
      const cred = vaultRes?.credentials?.bing_api_key
      const fromVault = (cred?.payload?.value || vaultRes?.env_vars?.BING_API_KEY || '').trim()
      if (fromVault) {
        bingApiKey = fromVault
        vaultSource = cred?.source ?? 'database'
      } else if (envMap.BING_API_KEY?.trim()) {
        bingApiKey = envMap.BING_API_KEY.trim()
        vaultSource = 'env_fallback'
      }

      bingResult.vault_source = vaultSource
      if (!bingApiKey) {
        bingResult.error =
          'bing_api_key unavailable in Console DB Credential Vault (run `aisaaskit console cred set --key bing_api_key --value <key>`).'
      } else {
        const siteUrl = `https://${domain}`
        bingResult.method = 'SubmitUrlBatch'
        try {
          let allBatchesOk = true
          for (let i = 0; i < collectedUrls.length; i += BING_SUBMIT_BATCH_SIZE) {
            const batchUrls = collectedUrls.slice(i, i + BING_SUBMIT_BATCH_SIZE)
            const batchRes = await fetchImpl(
              `https://ssl.bing.com/webmaster/api.svc/json/SubmitUrlBatch?apikey=${encodeURIComponent(bingApiKey)}`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json; charset=utf-8',
                  'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
                },
                body: JSON.stringify({ siteUrl, urlList: batchUrls }),
                signal: AbortSignal.timeout(15_000),
              },
            )
            const batchBody = await batchRes.text().catch(() => '')
            bingResult.http_status = batchRes.status

            if (batchRes.ok) {
              continue
            }
            allBatchesOk = false
            if (isBingQuotaExceeded(batchRes.status, batchBody)) {
              bingResult.quota_exceeded = true
              bingResult.fallback_used = true
              bingResult.method = 'SubmitFeed'
              bingResult.feed_url = effectiveFeedUrl

              const feedRes = await fetchImpl(
                `https://ssl.bing.com/webmaster/api.svc/json/SubmitFeed?apikey=${encodeURIComponent(bingApiKey)}`,
                {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    'User-Agent': `aisaaskit-cli/${CLI_VERSION}`,
                  },
                  body: JSON.stringify({ siteUrl, feedUrl: effectiveFeedUrl }),
                  signal: AbortSignal.timeout(15_000),
                },
              )
              const feedBody = await feedRes.text().catch(() => '')
              bingResult.http_status = feedRes.status
              if (feedRes.ok) {
                bingResult.submitted = true
              } else {
                bingResult.error = sanitizeBingErrorMessage(
                  `Bing SubmitFeed HTTP ${feedRes.status}: ${feedBody.slice(0, 180)}`,
                )
              }
            } else {
              bingResult.error = sanitizeBingErrorMessage(
                `Bing SubmitUrlBatch HTTP ${batchRes.status}: ${batchBody.slice(0, 180)}`,
              )
            }
            break
          }
          if (allBatchesOk) {
            bingResult.submitted = true
          }
        } catch (err) {
          bingResult.error = sanitizeBingErrorMessage(
            err instanceof Error ? err.message : String(err),
          )
        }
      }
    }
  }

  return {
    dry_run: dryRun,
    domain,
    host: domain,
    key_source: keySource,
    ...(keyFile ? { key_file: keyFile } : {}),
    key_location: keyLocation,
    sitemap_url: explicitSitemapUrl,
    url_count: collectedUrls.length,
    urls: collectedUrls,
    indexnow: indexNowResult,
    bing: bingResult,
  }
}

// ============================================================================
// Live HTTP Probe & SEO Matrix Joint Report
// ============================================================================

export interface LiveSeoProbeResult {
  domain: string
  reachable: boolean
  http_status: number
  latency_ms: number
  max_image_preview_large: boolean
  og_image_present: boolean
  og_image: string | null
  twitter_image_present: boolean
  image_object_jsonld: boolean
  serp_thumbnail_ready: boolean
  geo_capsule_or_table: boolean
  hreflang_count: number
  sitemap_ok: boolean
  sitemap_url_count: number
  image_sitemap_count: number
  sitemap_hreflang_count: number
  robots_ok: boolean
  ai_crawler_policy: 'explicit_allow' | 'allow_all' | 'partial_block' | 'blocked' | 'missing'
  blocked_ai_crawlers: string[]
  explicitly_allowed_ai_crawlers: string[]
  llms_txt_ok: boolean
  llms_txt_bytes: number
  error?: string
}

export async function probeLiveSiteSeoSignals(
  rawDomain: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LiveSeoProbeResult> {
  const domain = normalizeDomainHost(rawDomain)
  const origin = `https://${domain}`
  const headers = {
    'X-AISaaS-QA': '1',
    'User-Agent': `aisaaskit-seo-matrix/${CLI_VERSION}`,
  }
  const startedAt = Date.now()

  const safeFetch = async (
    url: string,
  ): Promise<{ ok: boolean; status: number; text: string; robotsHeader: string | null; error?: string }> => {
    try {
      const res = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(8_000),
      })
      const text = await res.text()
      return {
        ok: res.ok,
        status: res.status,
        text,
        robotsHeader: res.headers.get('x-robots-tag'),
      }
    } catch (err) {
      return {
        ok: false,
        status: 0,
        text: '',
        robotsHeader: null,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const [homeRes, sitemapRes, robotsRes, llmsRes] = await Promise.all([
    safeFetch(`${origin}/`),
    safeFetch(`${origin}/sitemap.xml`),
    safeFetch(`${origin}/robots.txt`),
    safeFetch(`${origin}/llms.txt`),
  ])
  const latencyMs = Date.now() - startedAt

  const sitemapParsed = sitemapRes.ok
    ? parseSitemapXmlUrls(sitemapRes.text)
    : { urls: [], childSitemaps: [] }

  let combinedSitemapXml = sitemapRes.ok ? sitemapRes.text : ''
  let sitemapUrlCount = sitemapParsed.urls.length
  if (sitemapRes.ok && sitemapParsed.childSitemaps.length > 0) {
    const sameOriginChildren = sitemapParsed.childSitemaps
      .filter((childUrl) => normalizeDomainHost(childUrl) === domain)
      .slice(0, 10)
    if (sameOriginChildren.length > 0) {
      const childResponses = await Promise.all(sameOriginChildren.map((u) => safeFetch(u)))
      const seenChildUrls = new Set<string>(sitemapParsed.urls)
      const xmlChunks: string[] = [sitemapRes.text]
      for (const childRes of childResponses) {
        if (!childRes.ok || !childRes.text) continue
        xmlChunks.push(childRes.text)
        const childParsed = parseSitemapXmlUrls(childRes.text)
        for (const u of childParsed.urls) seenChildUrls.add(u)
      }
      combinedSitemapXml = xmlChunks.join('\n')
      sitemapUrlCount = seenChildUrls.size > 0 ? seenChildUrls.size : sitemapParsed.childSitemaps.length
    } else {
      sitemapUrlCount = sitemapParsed.urls.length + sitemapParsed.childSitemaps.length
    }
  }

  const signals = inspectHtmlSeoGeo2026Signals(homeRes.ok ? homeRes.text : '', {
    robotsHeader: homeRes.robotsHeader,
    sitemapXml: sitemapRes.ok ? combinedSitemapXml : null,
  })

  const robotsPolicy =
    robotsRes.ok && robotsRes.text.trim().length > 0
      ? inspectRobotsAiCrawlerPolicy(robotsRes.text)
      : null
  const llmsAudit =
    llmsRes.ok && llmsRes.text.trim().length > 0 ? inspectLlmsTxtContent(llmsRes.text) : null

  return {
    domain,
    reachable: homeRes.status >= 200 && homeRes.status < 400,
    http_status: homeRes.status,
    latency_ms: latencyMs,
    max_image_preview_large: signals.max_image_preview_large,
    og_image_present: Boolean(signals.og_image),
    og_image: signals.og_image,
    twitter_image_present: Boolean(signals.twitter_image),
    image_object_jsonld: signals.has_image_object_jsonld,
    serp_thumbnail_ready: signals.serp_thumbnail_ready,
    geo_capsule_or_table: signals.geo_answer_capsule_or_table,
    hreflang_count: signals.hreflang_count,
    sitemap_ok: sitemapRes.ok,
    sitemap_url_count: sitemapUrlCount,
    image_sitemap_count: signals.sitemap_image_count,
    sitemap_hreflang_count: signals.sitemap_hreflang_count,
    robots_ok: robotsRes.ok,
    ai_crawler_policy: robotsPolicy ? robotsPolicy.policy : 'missing',
    blocked_ai_crawlers: robotsPolicy ? [...robotsPolicy.blocked] : [],
    explicitly_allowed_ai_crawlers: robotsPolicy ? [...robotsPolicy.explicitly_allowed] : [],
    llms_txt_ok: Boolean(llmsAudit?.valid),
    llms_txt_bytes: llmsAudit?.bytes ?? 0,
    ...(homeRes.error ? { error: homeRes.error } : {}),
  }
}

export interface SeoMatrixProjectMeta {
  project_id: string
  name?: string
  domain?: string | null
  site_type?: string | null
  is_frozen?: boolean
  status?: string | null
}

export interface SeoMatrixSiteRow {
  project_id: string
  name: string
  domain: string | null
  data_state: string
  gsc: {
    impressions: number
    clicks: number
    ctr_pct: number | null
    avg_position: number | null
    pos_1_20_count: number
    pos_1_20_queries: Array<{
      query: string
      impressions: number
      clicks: number
      position: number
      ctr_pct: number | null
    }>
  }
  indexing: {
    google_indexed: number | null
    google_total: number | null
    google_rate_pct: number | null
    bing_indexed: number | null
    bing_total: number | null
    bing_rate_pct: number | null
    unindexed_count: number
  }
  openseo: {
    tracked_keywords: number
    ranked_keywords: number
    top10_keywords: number
    ai_observations: number
    ai_mentions: number
    ai_mention_rate_pct: number | null
    ai_citations: number
    ai_citation_rate_pct: number | null
    engines_cited: number | null
    engines_total: number | null
  }
  live_probe: LiveSeoProbeResult | null
  gaps: string[]
  seo_error?: string
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null
}

function toNum(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim().length > 0) {
    const n = Number(val)
    if (Number.isFinite(n)) return n
  }
  return null
}

export function buildSeoMatrixSiteRow(
  project: SeoMatrixProjectMeta,
  seoPayload: Record<string, unknown> | null,
  liveProbe: LiveSeoProbeResult | null,
  seoError?: string,
): SeoMatrixSiteRow {
  const gscObj = asObj(seoPayload?.gsc)
  const idxObj = asObj(seoPayload?.indexing_summary) ?? asObj(seoPayload?.indexing)
  const oseoObj = asObj(seoPayload?.openseo)
  const geoIntel = asObj(oseoObj?.geo_intelligence)
  const geoSweep = asObj(seoPayload?.geo_sweep)

  const rawQueries = Array.isArray(seoPayload?.top_queries)
    ? seoPayload.top_queries
    : Array.isArray(seoPayload?.queries)
      ? seoPayload.queries
      : []

  const pos1To20: SeoMatrixSiteRow['gsc']['pos_1_20_queries'] = []
  for (const item of rawQueries) {
    const rec = asObj(item)
    if (!rec) continue
    const query = typeof rec.query === 'string' ? rec.query.trim() : ''
    const pos = toNum(rec.position ?? rec.avg_position)
    if (!query || pos === null || pos < 1 || pos > 20) continue
    pos1To20.push({
      query,
      impressions: toNum(rec.impressions) ?? 0,
      clicks: toNum(rec.clicks) ?? 0,
      position: Number(pos.toFixed(1)),
      ctr_pct: toNum(rec.ctrPct ?? rec.ctr_pct),
    })
  }
  pos1To20.sort((a, b) => b.impressions - a.impressions || a.position - b.position)

  const gscImpressions = toNum(gscObj?.impressions ?? seoPayload?.gsc_impressions) ?? 0
  const gscClicks = toNum(gscObj?.clicks ?? seoPayload?.gsc_clicks) ?? 0
  const gscCtrPct =
    toNum(gscObj?.ctr_pct ?? gscObj?.ctrPct) ??
    (gscImpressions > 0 ? Number(((gscClicks / gscImpressions) * 100).toFixed(2)) : null)
  const gscAvgPos = toNum(gscObj?.avg_position ?? gscObj?.avgPosition)

  const googleIndexed = toNum(idxObj?.google_indexed)
  const googleTotal = toNum(idxObj?.google_total)
  const googleRatePct =
    toNum(idxObj?.google_rate_pct) ??
    (googleIndexed !== null && googleTotal && googleTotal > 0
      ? Number(((googleIndexed / googleTotal) * 100).toFixed(2))
      : null)

  const bingIndexed = toNum(idxObj?.bing_indexed)
  const bingTotal = toNum(idxObj?.bing_total)
  const bingRatePct =
    toNum(idxObj?.bing_rate_pct) ??
    (bingIndexed !== null && bingTotal && bingTotal > 0
      ? Number(((bingIndexed / bingTotal) * 100).toFixed(2))
      : null)

  const unindexedArr = Array.isArray(seoPayload?.unindexed_urls)
    ? seoPayload.unindexed_urls
    : Array.isArray(seoPayload?.unindexed_sample)
      ? seoPayload.unindexed_sample
      : null
  const unindexedCount =
    unindexedArr !== null
      ? unindexedArr.length
      : googleIndexed !== null && googleTotal !== null
        ? Math.max(0, googleTotal - googleIndexed)
        : 0

  const oseoObs = toNum(oseoObj?.ai_observations)
  const oseoMentions = toNum(oseoObj?.ai_mentions)
  const oseoCitations = toNum(oseoObj?.ai_citations)
  const sweepObs = toNum(geoSweep?.ai_observations ?? geoSweep?.observations ?? geoSweep?.total_checks)
  const sweepMentions = toNum(geoSweep?.ai_mentions ?? geoSweep?.mentions ?? geoSweep?.brand_mentions)
  const sweepCitations = toNum(geoSweep?.ai_citations ?? geoSweep?.citations)
  const useSweepFallback = (oseoObs === null || oseoObs === 0) && sweepObs !== null && sweepObs > 0

  const effectiveAiObs = useSweepFallback ? sweepObs : (oseoObs ?? sweepObs ?? 0)
  const effectiveAiMentions = useSweepFallback ? (sweepMentions ?? 0) : (oseoMentions ?? sweepMentions ?? 0)
  const effectiveAiCitations = useSweepFallback ? (sweepCitations ?? 0) : (oseoCitations ?? sweepCitations ?? 0)

  const openseo = {
    tracked_keywords: toNum(oseoObj?.tracked_keywords) ?? 0,
    ranked_keywords: toNum(oseoObj?.ranked_keywords) ?? 0,
    top10_keywords: toNum(oseoObj?.top10_keywords) ?? 0,
    ai_observations: effectiveAiObs,
    ai_mentions: effectiveAiMentions,
    ai_mention_rate_pct:
      (useSweepFallback ? null : toNum(oseoObj?.ai_mention_rate_pct)) ??
      toNum(geoSweep?.ai_mention_rate_pct ?? geoSweep?.mention_rate_pct) ??
      (effectiveAiObs > 0 ? Number(((effectiveAiMentions / effectiveAiObs) * 100).toFixed(2)) : null),
    ai_citations: effectiveAiCitations,
    ai_citation_rate_pct:
      (useSweepFallback ? null : toNum(oseoObj?.ai_citation_rate_pct)) ??
      toNum(geoSweep?.ai_citation_rate_pct ?? geoSweep?.citation_rate_pct) ??
      (effectiveAiObs > 0 ? Number(((effectiveAiCitations / effectiveAiObs) * 100).toFixed(2)) : null),
    engines_cited: toNum(geoIntel?.engines_cited ?? geoSweep?.engines_cited),
    engines_total: toNum(geoIntel?.engines_total ?? geoSweep?.engines_total),
  }

  const gaps: string[] = []
  if (liveProbe) {
    if (!liveProbe.reachable) {
      gaps.push(`unreachable_http_${liveProbe.http_status}`)
    } else {
      if (!liveProbe.max_image_preview_large) gaps.push('missing_max_image_preview_large')
      if (!liveProbe.serp_thumbnail_ready) gaps.push('missing_serp_thumbnail')
      if (liveProbe.blocked_ai_crawlers.length > 0) gaps.push('ai_crawlers_blocked')
      if (!liveProbe.llms_txt_ok) gaps.push('missing_llms_txt')
      if (!liveProbe.geo_capsule_or_table) gaps.push('missing_geo_capsule_or_table')
    }
  }
  if (googleRatePct !== null && googleRatePct < 85) gaps.push('google_index_below_85pct')
  if (bingRatePct !== null && bingRatePct < 85) gaps.push('bing_index_below_85pct')
  if (pos1To20.length > 0 && gscClicks === 0 && gscImpressions >= 20) {
    gaps.push('pos_1_20_ctr_opportunity')
  }

  return {
    project_id: project.project_id,
    name: project.name || project.project_id,
    domain: project.domain ? normalizeDomainHost(project.domain) : null,
    data_state: String(seoPayload?.data_state ?? (seoError ? 'error' : 'unknown')),
    gsc: {
      impressions: gscImpressions,
      clicks: gscClicks,
      ctr_pct: gscCtrPct,
      avg_position: gscAvgPos,
      pos_1_20_count: pos1To20.length,
      pos_1_20_queries: pos1To20.slice(0, 5),
    },
    indexing: {
      google_indexed: googleIndexed,
      google_total: googleTotal,
      google_rate_pct: googleRatePct,
      bing_indexed: bingIndexed,
      bing_total: bingTotal,
      bing_rate_pct: bingRatePct,
      unindexed_count: unindexedCount,
    },
    openseo,
    live_probe: liveProbe,
    gaps,
    ...(seoError ? { seo_error: seoError } : {}),
  }
}

export function summarizeSeoMatrix(rows: readonly SeoMatrixSiteRow[]): Record<string, unknown> {
  const totalImpressions = rows.reduce((s, r) => s + r.gsc.impressions, 0)
  const totalClicks = rows.reduce((s, r) => s + r.gsc.clicks, 0)
  const totalPos1To20 = rows.reduce((s, r) => s + r.gsc.pos_1_20_count, 0)
  const totalUnindexed = rows.reduce((s, r) => s + r.indexing.unindexed_count, 0)
  const totalTrackedKw = rows.reduce((s, r) => s + r.openseo.tracked_keywords, 0)
  const totalAiCitations = rows.reduce((s, r) => s + r.openseo.ai_citations, 0)
  const totalAiMentions = rows.reduce((s, r) => s + r.openseo.ai_mentions, 0)

  const gRates = rows.map((r) => r.indexing.google_rate_pct).filter((x): x is number => x !== null)
  const bRates = rows.map((r) => r.indexing.bing_rate_pct).filter((x): x is number => x !== null)
  const probed = rows.filter((r) => r.live_probe !== null)
  const reachable = probed.filter((r) => r.live_probe?.reachable)

  return {
    projects_total: rows.length,
    probed_count: probed.length,
    reachable_count: reachable.length,
    gsc_impressions: totalImpressions,
    gsc_clicks: totalClicks,
    gsc_ctr_pct:
      totalImpressions > 0 ? Number(((totalClicks / totalImpressions) * 100).toFixed(2)) : null,
    pos_1_20_queries_total: totalPos1To20,
    google_avg_index_rate_pct:
      gRates.length > 0
        ? Number((gRates.reduce((a, b) => a + b, 0) / gRates.length).toFixed(2))
        : null,
    bing_avg_index_rate_pct:
      bRates.length > 0
        ? Number((bRates.reduce((a, b) => a + b, 0) / bRates.length).toFixed(2))
        : null,
    unindexed_total: totalUnindexed,
    openseo_tracked_keywords: totalTrackedKw,
    openseo_ai_mentions: totalAiMentions,
    openseo_ai_citations: totalAiCitations,
    live_probe_readiness: {
      max_image_preview_large: reachable.filter((r) => r.live_probe?.max_image_preview_large).length,
      serp_thumbnail_ready: reachable.filter((r) => r.live_probe?.serp_thumbnail_ready).length,
      og_image_present: reachable.filter((r) => r.live_probe?.og_image_present).length,
      ai_crawlers_allowed: reachable.filter(
        (r) =>
          r.live_probe?.ai_crawler_policy === 'allow_all' ||
          r.live_probe?.ai_crawler_policy === 'explicit_allow',
      ).length,
      llms_txt_ok: reachable.filter((r) => r.live_probe?.llms_txt_ok).length,
      geo_capsule_or_table: reachable.filter((r) => r.live_probe?.geo_capsule_or_table).length,
    },
  }
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const safeLimit = Math.max(1, Math.min(limit, items.length || 1))
  const results = new Array<R>(items.length)
  let nextIdx = 0

  const runners = Array.from({ length: safeLimit }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await worker(items[idx], idx)
    }
  })

  await Promise.all(runners)
  return results
}
