import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { controlApiPath } from '@aisaaskit/contracts'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ResolveConsoleConnectionOptions,
} from '../../core/console-client.js'
import {
  buildDiscoverKeywordsCreditPreflight,
  MANAGED_KEYWORD_METRICS_BATCH_SIZE,
  probeConsoleWalletBalance,
  unavailableWallet,
  type CreditPreflightEstimate,
} from '../../core/credit-preflight.js'
import { resolveVaultCredentials } from '../../core/credential-vault.js'
import type {
  SerpResultItem,
  SerpQualityAssessment,
  FreeIncumbentKillersReport,
  KeywordMetrics,
  FetchLike,
  DiscoverKeywordsReport,
  DiscoverKeywordMetricsRow,
} from './types.js'
import {
  hyphenSlug,
  normalizeHostname,
  GENERIC_SERP_PLATFORM_DOMAINS,
  decodeHtmlEntities,
  resolveHomeDir,
  USER_AGENT,
  fetchWithTimeout,
  readResponseTextWithTimeout,
  BROWSER_USER_AGENT,
  buildDiscoverVaultOptions,
} from './shared.js'
import { tokenizeSeedForPain, buildTokenSet, stemSimpleToken } from './pain.js'

const AUTHORITY_GIANT_DOMAIN_RE =
  /(?:^|\.)(?:wikipedia\.org|microsoft\.com|cloudflare\.com|google\.com|apple\.com|mozilla\.org|amazon\.com|aws\.amazon\.com|adobe\.com|canva\.com|hubspot\.com|shopify\.com|stripe\.com|semrush\.com|ahrefs\.com|moz\.com|forbes\.com|ibm\.com|oracle\.com|cisco\.com|w3\.org|web\.dev|ietf\.org|owasp\.org|cloudflare\.net|github\.io|gov|edu|ac\.uk)$/i

const DICTIONARY_TRANSLATION_DOMAIN_RE =
  /(?:^|\.)(?:dictionary\.cambridge\.org|iciba\.com|dict\.cn|youdao\.com|merriam-webster\.com|oxfordlearnersdictionaries\.com|oed\.com|collinsdictionary\.com|dictionary\.com|thesaurus\.com|ldoceonline\.com|macmillandictionary\.com|vocabulary\.com|thefreedictionary\.com|wordreference\.com|linguee\.com|reverso\.net|wiktionary\.org|urbandictionary\.com|deepl\.com|fanyi\.baidu\.com|translate\.baidu\.com|fanyi\.qq\.com|fanyi\.sogou\.com|haici\.com|hjenglish\.com)$/i

const DICTIONARY_TRANSLATION_URL_RE =
  /^https?:\/\/(?:(?:[^/]+\.)?bing\.com\/dict(?:\/|$|\?)|translate\.google\.[^/]+(?:\/|$|\?))/i

const DICTIONARY_TITLE_CUE_RE =
  /(?:是什么意思|在线翻译|在线词典|词典|音标|例句|\b(?:english meaning|dictionary|thesaurus|definition of|meaning of|pronunciation|synonyms|antonyms)\b)/i

export function isDictionaryOrTranslationResult(domain: string, url?: string): boolean {
  const cleanDomain = domain.trim().toLowerCase().replace(/^www\./, '')
  if (cleanDomain && DICTIONARY_TRANSLATION_DOMAIN_RE.test(cleanDomain)) return true
  if (cleanDomain && /^translate\.google\./i.test(cleanDomain)) return true
  if (url && DICTIONARY_TRANSLATION_URL_RE.test(url.trim())) return true
  return false
}

export function classifySerpDomain(
  domain: string,
  query: string,
  url?: string,
): SerpResultItem['kind'] {
  const d = domain.toLowerCase()
  if (isDictionaryOrTranslationResult(d, url)) {
    return 'dictionary_reference'
  }
  if (/(?:reddit\.com|quora\.com|youtube\.com|pinterest\.|facebook\.com|stackexchange\.com|fandom\.com|github\.com)/.test(d)) {
    return 'ugc_forum'
  }
  if (/(?:poki\.com|crazygames\.com|itch\.io|coolmathgames\.com|nytimes\.com|puzzle-)/.test(d)) {
    return 'game_portal'
  }
  if (AUTHORITY_GIANT_DOMAIN_RE.test(d)) {
    return 'authority_giant'
  }
  const queryTokens = hyphenSlug(query).split('-').filter((t) => t.length >= 4)
  if (queryTokens.length > 0 && queryTokens.every((t) => d.includes(t))) {
    return 'emd_competitor'
  }
  if (/(?:medium\.com|wikihow\.com|blog|guide|tips)/.test(d)) {
    return 'editorial_blog'
  }
  return 'other'
}

function positionWeightForSerp(position: number | undefined, index: number): number {
  const pos =
    typeof position === 'number' && Number.isFinite(position) && position > 0
      ? Math.trunc(position)
      : index + 1
  if (pos === 1) return 1.6
  if (pos === 2) return 1.4
  if (pos === 3) return 1.2
  if (pos <= 5) return 1.0
  return 0.75
}

export function computeSerpWeaknessScore(results: readonly SerpResultItem[]): number {
  const nonDict = results.filter(
    (r) => r.kind !== 'dictionary_reference' && !isDictionaryOrTranslationResult(r.domain, r.url),
  )
  if (nonDict.length === 0) return 0
  let weightedSum = 0
  let totalWeight = 0
  for (let idx = 0; idx < nonDict.length; idx++) {
    const r = nonDict[idx]!
    const weight = positionWeightForSerp(r.position, idx)
    let delta: number
    if (r.kind === 'ugc_forum') delta = 12
    else if (r.kind === 'editorial_blog') delta = 10
    else if (r.kind === 'authority_giant') delta = -9
    else if (r.kind === 'emd_competitor') delta = -8
    else if (isEffectiveFreeIncumbentKillerItem(r)) delta = -7
    else if (r.kind === 'game_portal') delta = -4
    else delta = -2
    weightedSum += delta * weight
    totalWeight += weight
  }
  const weightedAvg = totalWeight > 0 ? weightedSum / Math.max(totalWeight, 4.5) : 0
  return Math.max(0, Math.min(100, Math.round(50 + weightedAvg * 5.5)))
}

const SERP_QUALITY_GENERIC_MODIFIERS = new Set([
  'free',
  'best',
  'online',
  'top',
  'simple',
  'easy',
  'fast',
  'quick',
  'tool',
  'tools',
  'app',
  'apps',
  'generator',
  'checker',
  'maker',
  'builder',
  'creator',
  'software',
  'website',
  'site',
  'for',
  'the',
  'and',
  'with',
  'how',
  'to',
])

export function assessSerpQuality(
  results: readonly SerpResultItem[],
  query: string,
  opts?: { cnPortalFilteredCount?: number },
): SerpQualityAssessment {
  const englishQuery = isEnglishOnlyQuery(query)
  const cnFiltered = englishQuery && typeof opts?.cnPortalFilteredCount === 'number' && opts.cnPortalFilteredCount > 0
    ? Math.trunc(opts.cnPortalFilteredCount)
    : 0

  if (results.length === 0) {
    if (cnFiltered > 0) {
      return {
        degraded: true,
        reason: 'locale_mismatch_fallback',
        dictionary_count: 0,
        dictionary_ratio: 0,
        cjk_locale_mismatch_count: cnFiltered,
        multi_word_coverage_ratio: 0,
        effective_weakness_score: 0,
        warning: `SERP results degraded (locale_mismatch_fallback: ${cnFiltered}/${cnFiltered} CN portal hits for English seed "${query}"); weakness score neutralized to 0. Verify real US/EN SERP via OpenSEO MCP.`,
      }
    }
    return {
      degraded: true,
      reason: 'empty_serp',
      dictionary_count: 0,
      dictionary_ratio: 0,
      cjk_locale_mismatch_count: 0,
      multi_word_coverage_ratio: 0,
      effective_weakness_score: 0,
      warning: 'No SERP results returned; competition is unverified (verify via OpenSEO MCP).',
    }
  }

  const isDict = (r: SerpResultItem) =>
    r.kind === 'dictionary_reference' || isDictionaryOrTranslationResult(r.domain, r.url)

  const dictionaryCount = results.filter(isDict).length
  const dictionaryRatio = dictionaryCount / results.length
  const top3DictCount = results.slice(0, 3).filter(isDict).length
  const nonDictResults = results.filter((r) => !isDict(r))

  const cjkRe = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/
  const inResultCjkTitleCount = englishQuery
    ? results.filter((r) => cjkRe.test(r.title)).length
    : 0
  const inResultLocaleMismatchCount = englishQuery
    ? results.filter((r) => cjkRe.test(r.title) || CN_PORTAL_DOMAINS_RE.test(r.domain)).length
    : 0
  const totalObservedForLocale = results.length + cnFiltered
  const cjkMismatchCount = inResultLocaleMismatchCount + cnFiltered
  const inResultCjkRatio = inResultCjkTitleCount / results.length
  const totalLocaleMismatchRatio =
    totalObservedForLocale > 0 ? cjkMismatchCount / totalObservedForLocale : 0

  const { rawTokens } = tokenizeSeedForPain(query)
  const coreTokens = rawTokens.filter((t) => !SERP_QUALITY_GENERIC_MODIFIERS.has(t))
  const effectiveTokens = coreTokens.length > 0 ? coreTokens : rawTokens
  const isMultiWordSeed = rawTokens.length >= 2
  const requiredMatchCount = Math.min(2, effectiveTokens.length)
  const definitionTitleCount = results.filter((r) => DICTIONARY_TITLE_CUE_RE.test(r.title)).length

  let multiTokenMatchCount = 0
  for (const r of nonDictResults) {
    const tokenSet = buildTokenSet(`${r.title} ${r.url} ${r.domain}`)
    const matched = effectiveTokens.filter((t) => tokenSet.has(t) || tokenSet.has(stemSimpleToken(t)))
    if (matched.length >= requiredMatchCount) {
      multiTokenMatchCount++
    }
  }

  const multiWordCoverageRatio = isMultiWordSeed ? multiTokenMatchCount / results.length : 1

  let degraded = false
  let reason: string | undefined

  if (dictionaryCount === results.length || dictionaryRatio >= 0.5 || top3DictCount >= 2) {
    degraded = true
    reason = 'dictionary_or_single_token_fallback'
  } else if (
    isMultiWordSeed &&
    (dictionaryCount >= 1 || definitionTitleCount >= Math.ceil(results.length / 2)) &&
    multiTokenMatchCount === 0
  ) {
    degraded = true
    reason = 'dictionary_or_single_token_fallback'
  } else if (englishQuery && (inResultCjkRatio >= 0.5 || totalLocaleMismatchRatio > 0.5)) {
    degraded = true
    reason = 'locale_mismatch_fallback'
  } else if (isMultiWordSeed && multiWordCoverageRatio < 0.3) {
    degraded = true
    reason = 'dictionary_or_single_token_fallback'
  }

  const rawWeakness = computeSerpWeaknessScore(results)
  const effectiveWeakness = degraded
    ? nonDictResults.length === 0
      ? 0
      : Math.min(50, rawWeakness)
    : rawWeakness

  const warning = degraded
    ? reason === 'locale_mismatch_fallback'
      ? `SERP results degraded (locale_mismatch_fallback: ${cjkMismatchCount}/${totalObservedForLocale} non-English/CN-portal hits for English seed "${query}"); weakness score neutralized to ${effectiveWeakness}. Verify real US/EN SERP via OpenSEO MCP.`
      : `SERP results degraded (dictionary_or_single_token_fallback: ${dictionaryCount}/${results.length} dictionary/translation hits, ${Math.round(multiWordCoverageRatio * 100)}% multi-word coverage for "${query}"); weakness score neutralized to ${effectiveWeakness}. Verify real competition via OpenSEO MCP.`
    : undefined

  return {
    degraded,
    ...(reason ? { reason } : {}),
    dictionary_count: dictionaryCount,
    dictionary_ratio: Number(dictionaryRatio.toFixed(2)),
    cjk_locale_mismatch_count: cjkMismatchCount,
    multi_word_coverage_ratio: Number(multiWordCoverageRatio.toFixed(2)),
    effective_weakness_score: effectiveWeakness,
    ...(warning ? { warning } : {}),
  }
}

export const FREE_INCUMBENT_KILLER_DOMAINS: readonly string[] = [
  'search.google.com',
  'developers.google.com',
  'pagespeed.web.dev',
  'validator.schema.org',
  'schema.org',
  'json-ld.org',
  'omnicalculator.com',
  'calculator.net',
  'technicalseo.com',
  'classyschema.org',
  'wave.webaim.org',
  'canva.com',
  'hubspot.com',
  'shopify.com',
  'ahrefs.com',
  'semrush.com',
  'w3.org',
  'mxtoolbox.com',
  'smallpdf.com',
  'ilovepdf.com',
  'adobe.com',
  'pdf24.org',
  'remove.bg',
  'photopea.com',
  'cloudconvert.com',
  'convertio.co',
  'ezgif.com',
  'regex101.com',
  'desmos.com',
  'timeanddate.com',
  'freeprivacypolicy.com',
  'termly.io',
  'admakeai.com',
  'adrio.ai',
  'labelzoom.com',
  'blocklayer.com',
  'weglot.com',
]

const CONTENT_BLOG_EXEMPT_INCUMBENT_DOMAINS = new Set([
  'shopify.com',
  'hubspot.com',
  'ahrefs.com',
  'semrush.com',
  'canva.com',
  'adobe.com',
  'weglot.com',
])

const NON_INDIE_PAGE1_EXTRA_RE =
  /(?:^|\.)(?:reddit\.com|quora\.com|youtube\.com|pinterest\.[a-z.]+|facebook\.com|instagram\.com|tiktok\.com|twitter\.com|x\.com|linkedin\.com|stackexchange\.com|stackoverflow\.com|fandom\.com|github\.com|medium\.com|wikihow\.com|techradar\.com|g2\.com|capterra\.com|trustpilot\.com|producthunt\.com|zapier\.com|nytimes\.com|bbc\.co\.uk|cnn\.com|theguardian\.com|wired\.com|theverge\.com|techcrunch\.com|pcmag\.com|cnet\.com|zdnet\.com|investopedia\.com|nerdwallet\.com|bankrate\.com|notion\.so|figma\.com|atlassian\.com|slack\.com|salesforce\.com|dropbox\.com|intuit\.com|grammarly\.com|openai\.com|wix\.com|squarespace\.com|jotform\.com|camscanner\.com|sejda\.com|pdf24\.org|adobe\.com|cloudflare\.com|stripe\.com|vercel\.com|netlify\.com)$/i

const REGIONAL_PLATFORM_DOMAIN_RE =
  /(?:^|\.)(?:amazon|google|ebay|yahoo)\.(?:[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/i

function isGenericSerpPlatformHost(host: string): boolean {
  if (!host) return false
  for (const platform of GENERIC_SERP_PLATFORM_DOMAINS) {
    if (host === platform || host.endsWith(`.${platform}`)) return true
  }
  return REGIONAL_PLATFORM_DOMAIN_RE.test(host)
}

function matchFreeIncumbentKillerKey(domainOrUrl: string): string | null {
  const host = normalizeHostname(domainOrUrl)
  if (!host) return null
  let bestMatch: string | null = null
  for (const incumbent of FREE_INCUMBENT_KILLER_DOMAINS) {
    if (host === incumbent || host.endsWith(`.${incumbent}`)) {
      if (!bestMatch || incumbent.length > bestMatch.length) {
        bestMatch = incumbent
      }
    }
  }
  return bestMatch
}

function isPureContentBlogUrl(host: string, url?: string): boolean {
  if (host.startsWith('blog.') || host.startsWith('guides.') || host.startsWith('learn.')) {
    return true
  }
  if (!url) return false
  try {
    const parsed = new URL(url.includes('://') ? url : `https://${url}`)
    const path = parsed.pathname.toLowerCase()
    if (/(?:^|\/)(?:blog|guides|learn)(?:\/|$)/.test(path)) {
      return true
    }
  } catch {
    // ignore invalid URL
  }
  return false
}

function isEffectiveFreeIncumbentKillerItem(
  item: Pick<SerpResultItem, 'domain'> & Partial<Pick<SerpResultItem, 'url'>>,
): boolean {
  const host = normalizeHostname(item.domain || item.url || '')
  if (!host) return false
  const key = matchFreeIncumbentKillerKey(host)
  if (!key) return false
  if (CONTENT_BLOG_EXEMPT_INCUMBENT_DOMAINS.has(key) && isPureContentBlogUrl(host, item.url)) {
    return false
  }
  return true
}

export function isFreeIncumbentKillerDomain(domainOrUrl: string): boolean {
  return matchFreeIncumbentKillerKey(domainOrUrl) !== null
}

export function detectFreeIncumbentKillers(
  serpResults: ReadonlyArray<
    Pick<SerpResultItem, 'domain'> & Partial<Pick<SerpResultItem, 'position' | 'url' | 'kind'>>
  >,
): FreeIncumbentKillersReport {
  const top10 = serpResults.slice(0, 10)
  const freeKillerDomains: string[] = []
  const seenFreeKillerKeys = new Set<string>()
  const top5FreeKillerKeys = new Set<string>()
  const indieHosts = new Set<string>()

  for (let idx = 0; idx < top10.length; idx++) {
    const item = top10[idx]!
    const host = normalizeHostname(item.domain || item.url || '')
    if (!host) continue
    const inTop5 =
      typeof item.position === 'number' && Number.isFinite(item.position) && item.position > 0
        ? item.position <= 5
        : idx < 5

    const matchedKey = matchFreeIncumbentKillerKey(host)
    if (matchedKey) {
      const exemptContentBlog =
        CONTENT_BLOG_EXEMPT_INCUMBENT_DOMAINS.has(matchedKey) && isPureContentBlogUrl(host, item.url)
      if (!exemptContentBlog) {
        if (!seenFreeKillerKeys.has(matchedKey)) {
          seenFreeKillerKeys.add(matchedKey)
          freeKillerDomains.push(matchedKey)
        }
        if (inTop5) {
          top5FreeKillerKeys.add(matchedKey)
        }
      }
      // Even when a multi-purpose giant's blog post is exempt from free-tool killer count, it is never an indie site.
      continue
    }

    const isNonIndie =
      item.kind === 'authority_giant' ||
      item.kind === 'dictionary_reference' ||
      item.kind === 'ugc_forum' ||
      item.kind === 'game_portal' ||
      AUTHORITY_GIANT_DOMAIN_RE.test(host) ||
      isDictionaryOrTranslationResult(host, item.url) ||
      isGenericSerpPlatformHost(host) ||
      NON_INDIE_PAGE1_EXTRA_RE.test(host)

    if (!isNonIndie) {
      indieHosts.add(host)
    }
  }

  return {
    free_killer_count: freeKillerDomains.length,
    top5_free_killer_count: top5FreeKillerKeys.size,
    free_killer_domains: freeKillerDomains,
    high_free_substitution_risk: top5FreeKillerKeys.size >= 2,
    has_indie_on_page1: indieHosts.size > 0,
    indie_page1_count: indieHosts.size,
  }
}

function isAntiBotOrCaptchaHtml(html: string): boolean {
  return (
    /<title>\s*(?:captcha|verify you are human|just a moment|robot or human|security check|ddg[-\s]*captcha)/i.test(
      html,
    ) || /class=["'][^"']*anomaly-modal/i.test(html)
  )
}

const CN_PORTAL_DOMAINS_RE =
  /(?:^|\.)(?:baidu\.com|zhihu\.com|csdn\.net|sogou\.com|so\.com|jianshu\.com|cnblogs\.com|163\.com|sina\.com\.cn|qq\.com)$/i

function isEnglishOnlyQuery(query: string): boolean {
  return /[a-zA-Z]/.test(query) && !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(query)
}

interface SerpParseStats {
  cnPortalFiltered: number
}

const GOOGLE_REDIRECT_HOST_RE = /^(?:www\.)?google\.[a-z.]+$/i
const GOOGLE_REDIRECT_PATH_RE = /^\/(?:goto|url|aclk)(?:\/|$)/i
const YAHOO_AD_URL_RE =
  /(?:\/cbclk\b|\/aclick\b|\/adclick\b|ad_domain=|googleadservices\.com|doubleclick\.net|bing\.com\/aclick|clickserve\.dartsearch\.net)/i

function isGoogleHost(host: string): boolean {
  return host === 'google.com' || host.endsWith('.google.com') || GOOGLE_REDIRECT_HOST_RE.test(host)
}

function decodeBingClickRedirect(rawHref: string): string {
  const uParam = /[?&]u=a1([A-Za-z0-9_-]+)/.exec(rawHref)
  if (uParam) {
    try {
      const decoded = Buffer.from(uParam[1]!, 'base64url').toString('utf8')
      if (/^https?:\/\//.test(decoded)) return decoded
    } catch {
      // keep raw
    }
  }
  return rawHref
}

function pushOrganicSerpItem(
  items: SerpResultItem[],
  seenUrls: Set<string>,
  rawHref: string,
  rawTitleHtml: string,
  query: string,
  skipHostRe?: RegExp,
  explicitDomain?: string,
  opts?: { hrefDecoded?: boolean; stats?: SerpParseStats },
): void {
  if (items.length >= 10) return
  const cleanExplicitDomain = explicitDomain
    ? normalizeHostname(explicitDomain)
    : ''
  let href = (opts?.hrefDecoded ? rawHref : decodeHtmlEntities(rawHref)).trim()
  if (!href && cleanExplicitDomain) {
    href = `https://${cleanExplicitDomain}`
  }
  let parsedUrl: URL
  try {
    parsedUrl = new URL(href)
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return
  } catch {
    if (cleanExplicitDomain && !isGoogleHost(cleanExplicitDomain)) {
      href = `https://${cleanExplicitDomain}`
      try {
        parsedUrl = new URL(href)
      } catch {
        return
      }
    } else {
      return
    }
  }

  let urlHost = parsedUrl.hostname.replace(/^www\./, '').toLowerCase()

  // Handle Google redirect URLs (e.g. OpenSEO returning google.com/goto?url=...)
  if (isGoogleHost(urlHost) && GOOGLE_REDIRECT_PATH_RE.test(parsedUrl.pathname)) {
    const candidateTarget = parsedUrl.searchParams.get('url') ?? parsedUrl.searchParams.get('q')
    let unwrapped: URL | null = null
    if (candidateTarget && /^https?:\/\//i.test(candidateTarget.trim())) {
      try {
        const targetUrl = new URL(candidateTarget.trim())
        const targetHost = targetUrl.hostname.replace(/^www\./, '').toLowerCase()
        if (
          (targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:') &&
          !(isGoogleHost(targetHost) && GOOGLE_REDIRECT_PATH_RE.test(targetUrl.pathname))
        ) {
          unwrapped = targetUrl
        }
      } catch {
        unwrapped = null
      }
    }

    if (unwrapped) {
      href = unwrapped.toString()
      parsedUrl = unwrapped
      urlHost = unwrapped.hostname.replace(/^www\./, '').toLowerCase()
    } else if (cleanExplicitDomain && !isGoogleHost(cleanExplicitDomain)) {
      href = `https://${cleanExplicitDomain}`
      try {
        parsedUrl = new URL(href)
        urlHost = cleanExplicitDomain
      } catch {
        return
      }
    } else {
      // Never masquerade google.com/goto without a real target domain as an authority_giant result
      return
    }
  }

  const domain =
    cleanExplicitDomain && !isGoogleHost(cleanExplicitDomain)
      ? cleanExplicitDomain
      : cleanExplicitDomain || urlHost
  if (!domain || (skipHostRe && skipHostRe.test(domain))) return
  if (isEnglishOnlyQuery(query) && CN_PORTAL_DOMAINS_RE.test(domain)) {
    if (opts?.stats) opts.stats.cnPortalFiltered += 1
    return
  }
  if (seenUrls.has(href)) return
  const title = decodeHtmlEntities(rawTitleHtml.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim())
  if (!title) return
  seenUrls.add(href)
  const classifyHref =
    cleanExplicitDomain && isGoogleHost(urlHost) && !isGoogleHost(cleanExplicitDomain)
      ? `https://${domain}`
      : href
  items.push({
    position: items.length + 1,
    title,
    domain,
    url: href,
    kind: classifySerpDomain(domain, query, classifyHref),
  })
}

export function parseDuckDuckGoHtml(
  html: string,
  query: string,
  stats?: SerpParseStats,
): SerpResultItem[] {
  if (isAntiBotOrCaptchaHtml(html)) return []
  const items: SerpResultItem[] = []
  const seenUrls = new Set<string>()
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
  const classMatchFor = (attrs: string, className: string): boolean => {
    const classAttr = /\bclass=["']([^"']+)["']/i.exec(attrs)?.[1]
    if (!classAttr) return false
    return classAttr.split(/\s+/).includes(className)
  }

  for (const targetClass of ['result__a', 'result-link']) {
    for (const m of html.matchAll(anchorRe)) {
      if (items.length >= 10) break
      const attrs = m[1] ?? ''
      if (!classMatchFor(attrs, targetClass)) continue
      const hrefAttr = /\bhref=["']([^"']+)["']/i.exec(attrs)?.[1]
      if (!hrefAttr) continue
      let rawHref = decodeHtmlEntities(hrefAttr)
      if (rawHref.includes('/y.js') || rawHref.includes('ad_domain=')) continue
      if (rawHref.startsWith('//')) rawHref = `https:${rawHref}`
      const uddgMatch = /[?&]uddg=([^&]+)/.exec(rawHref)
      if (uddgMatch) {
        try {
          rawHref = decodeURIComponent(uddgMatch[1]!)
        } catch {
          // keep raw
        }
      }
      pushOrganicSerpItem(items, seenUrls, rawHref, m[2] ?? '', query, /(?:^|\.)duckduckgo\.com$/i, undefined, {
        hrefDecoded: true,
        stats,
      })
    }
    if (items.length > 0) break
  }
  return items
}

export function parseBraveSearchHtml(
  html: string,
  query: string,
  stats?: SerpParseStats,
): SerpResultItem[] {
  if (isAntiBotOrCaptchaHtml(html)) return []
  const items: SerpResultItem[] = []
  const seenUrls = new Set<string>()
  const cardBoundaryRe = /(?=<div[^>]+class=["'](?:[^"']*\s)?snippet(?:\s[^"']*)?["'])/i
  const cardStarts = html
    .split(cardBoundaryRe)
    .filter((chunk) => /^<div[^>]+class=["'](?:[^"']*\s)?snippet(?:\s[^"']*)?["']/i.test(chunk))
  const linkRe = /<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i
  for (const card of cardStarts) {
    if (items.length >= 10) break
    const m = linkRe.exec(card)
    if (!m) continue
    const anchorInner = m[2] ?? ''
    const titleInner =
      /<(?:div|span)[^>]+class=["'][^"']*(?:snippet-title|\btitle\b)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/i.exec(
        anchorInner,
      )?.[1] ?? anchorInner
    pushOrganicSerpItem(items, seenUrls, m[1] ?? '', titleInner, query, /(?:^|\.)brave\.com$/i, undefined, {
      stats,
    })
  }
  return items
}

export function parseBingRss(
  xml: string,
  query: string,
  stats?: SerpParseStats,
): SerpResultItem[] {
  if (isAntiBotOrCaptchaHtml(xml)) return []
  const items: SerpResultItem[] = []
  const seenUrls = new Set<string>()
  const itemRe = /<item>([\s\S]*?)<\/item>/gi
  for (const m of xml.matchAll(itemRe)) {
    if (items.length >= 10) break
    const block = m[1] ?? ''
    const rawTitle = /<title>([\s\S]*?)<\/title>/i
      .exec(block)?.[1]
      ?.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')
    const rawLink = /<link>([\s\S]*?)<\/link>/i
      .exec(block)?.[1]
      ?.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')
    if (!rawTitle || !rawLink) continue
    const decodedHref = decodeBingClickRedirect(decodeHtmlEntities(rawLink.trim()))
    pushOrganicSerpItem(items, seenUrls, decodedHref, rawTitle, query, /(?:^|\.)bing\.com$/i, undefined, {
      hrefDecoded: true,
      stats,
    })
  }
  return items
}

export function parseYahooSearchHtml(
  html: string,
  query: string,
  stats?: SerpParseStats,
): SerpResultItem[] {
  if (isAntiBotOrCaptchaHtml(html)) return []
  const items: SerpResultItem[] = []
  const seenUrls = new Set<string>()
  const re =
    /<h3[^>]+class=["'][^"']*\btitle\b[^"']*["'][^>]*>\s*<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  for (const m of html.matchAll(re)) {
    if (items.length >= 10) break
    let rawHref = decodeHtmlEntities(m[1] ?? '')
    if (YAHOO_AD_URL_RE.test(rawHref)) continue
    const ruMatch = /\/RU=([^/]+)\//.exec(rawHref)
    if (ruMatch) {
      try {
        rawHref = decodeURIComponent(ruMatch[1]!)
      } catch {
        // keep raw
      }
    }
    if (YAHOO_AD_URL_RE.test(rawHref)) continue
    // Strip <span> tags while preserving inner text; drop a leading bare-domain breadcrumb span only when followed by title text
    let rawAnchorTitle = m[2] ?? ''
    const leadingDomainSpan = /^\s*<span[^>]*>\s*([a-z0-9-]+(?:\.[a-z0-9-]+)+)\s*<\/span>([\s\S]+)$/i.exec(
      rawAnchorTitle,
    )
    if (leadingDomainSpan && leadingDomainSpan[2]!.replace(/<[^>]+>/g, '').trim().length > 0) {
      rawAnchorTitle = leadingDomainSpan[2]!
    }
    const cleanedTitle = rawAnchorTitle.replace(/<\/?span[^>]*>/gi, ' ')
    pushOrganicSerpItem(items, seenUrls, rawHref, cleanedTitle, query, /(?:^|\.)yahoo\.com$/i, undefined, {
      hrefDecoded: true,
      stats,
    })
  }
  return items
}

export function parseBingHtml(
  html: string,
  query: string,
  stats?: SerpParseStats,
): SerpResultItem[] {
  if (isAntiBotOrCaptchaHtml(html)) return []
  const items: SerpResultItem[] = []
  const seenUrls = new Set<string>()
  const liRe = /<li[^>]+class=["'][^"']*\bb_algo\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi
  const h2LinkRe = /<h2[^>]*>[\s\S]*?<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i
  for (const liMatch of html.matchAll(liRe)) {
    if (items.length >= 10) break
    const m = h2LinkRe.exec(liMatch[1] ?? '')
    if (!m) continue
    const rawHref = decodeBingClickRedirect(decodeHtmlEntities(m[1] ?? ''))
    pushOrganicSerpItem(items, seenUrls, rawHref, m[2] ?? '', query, /(?:^|\.)bing\.com$/i, undefined, {
      hrefDecoded: true,
      stats,
    })
  }
  return items
}

interface QuantitativeSeoConfig {
  provider: 'openseo' | 'dataforseo'
  openseoUrl?: string
  openseoKey?: string
  dataforseoLogin?: string
  dataforseoPassword?: string
}

async function resolveQuantitativeSeoConfig(
  fetchImpl?: typeof fetch,
  consoleOpts?: ResolveConsoleConnectionOptions,
): Promise<QuantitativeSeoConfig | null> {
  // 1. Vault-first: read decrypted platform credentials from Console DB Credential Vault
  let openseoUrl: string | undefined
  let openseoKey: string | undefined
  const vault = await resolveVaultCredentials(
    buildDiscoverVaultOptions(['openseo_api_key'], fetchImpl, consoleOpts),
  ).catch(() => null)
  const vaultOpenSeo = vault?.credentials?.openseo_api_key
  const resolvedVaultKey = (
    vaultOpenSeo?.payload?.value ||
    vaultOpenSeo?.env_vars?.OPENSEO_API_KEY ||
    vault?.env_vars?.OPENSEO_API_KEY ||
    ''
  ).trim()
  if (resolvedVaultKey) {
    openseoKey = resolvedVaultKey
    openseoUrl = (
      vaultOpenSeo?.payload?.base_url ||
      vaultOpenSeo?.env_vars?.OPENSEO_BASE_URL ||
      vaultOpenSeo?.env_vars?.OPENSEO_API_URL ||
      vaultOpenSeo?.env_vars?.OPENSEO_MCP_URL ||
      vault?.env_vars?.OPENSEO_BASE_URL ||
      vault?.env_vars?.OPENSEO_API_URL ||
      vault?.env_vars?.OPENSEO_MCP_URL ||
      process.env.OPENSEO_BASE_URL ||
      process.env.OPENSEO_API_URL ||
      process.env.OPENSEO_MCP_URL ||
      ''
    ).trim() || undefined
  }

  // 2. Offline/test fallback: process.env and ~/.config/aisaas/discover.json
  if (!openseoUrl) {
    openseoUrl = (
      process.env.OPENSEO_BASE_URL ??
      process.env.OPENSEO_API_URL ??
      process.env.OPENSEO_MCP_URL
    )?.trim()
  }
  if (!openseoKey) openseoKey = process.env.OPENSEO_API_KEY?.trim()
  let dataforseoLogin = process.env.DATAFORSEO_LOGIN?.trim()
  let dataforseoPassword = process.env.DATAFORSEO_PASSWORD?.trim()

  const discoverJsonPath = join(resolveHomeDir(), '.config', 'aisaas', 'discover.json')
  if ((!openseoUrl || !openseoKey || !dataforseoLogin || !dataforseoPassword) && existsSync(discoverJsonPath)) {
    try {
      const cfg = JSON.parse(readFileSync(discoverJsonPath, 'utf8')) as Record<string, unknown>
      const str = (keys: string[]) => {
        for (const k of keys) {
          const v = cfg[k]
          if (typeof v === 'string' && v.trim()) return v.trim()
        }
        return undefined
      }
      if (!openseoUrl) {
        openseoUrl = str([
          'openseo_base_url',
          'openseoBaseUrl',
          'OPENSEO_BASE_URL',
          'openseo_api_url',
          'openseoApiUrl',
          'OPENSEO_API_URL',
          'openseo_mcp_url',
          'openseoMcpUrl',
          'OPENSEO_MCP_URL',
        ])
      }
      if (!openseoKey) openseoKey = str(['openseo_api_key', 'openseoApiKey', 'OPENSEO_API_KEY'])
      if (!dataforseoLogin) dataforseoLogin = str(['dataforseo_login', 'dataforseoLogin', 'DATAFORSEO_LOGIN'])
      if (!dataforseoPassword) {
        dataforseoPassword = str(['dataforseo_password', 'dataforseoPassword', 'DATAFORSEO_PASSWORD'])
      }
    } catch {
      // ignore invalid discover.json
    }
  }

  if (openseoUrl && openseoKey) {
    const normalizedBaseUrl = openseoUrl.replace(/\/+$/, '').replace(/\/mcp$/i, '')
    return { provider: 'openseo', openseoUrl: normalizedBaseUrl, openseoKey }
  }
  if (dataforseoLogin && dataforseoPassword) {
    return { provider: 'dataforseo', dataforseoLogin, dataforseoPassword }
  }
  return null
}

function parseStrictFiniteNumber(v: unknown): number | undefined {
  if (typeof v === 'number') {
    return Number.isFinite(v) ? v : undefined
  }
  if (typeof v === 'string') {
    const trimmed = v.trim()
    if (!trimmed) return undefined
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function writeCacheFileSafely(cacheDir: string, cacheFile: string, payload: unknown): void {
  let tmpCache: string | undefined
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    tmpCache = `${cacheFile}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmpCache, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpCache, cacheFile)
  } catch {
    if (tmpCache) {
      try {
        unlinkSync(tmpCache)
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

function extractOptionalMetrics(obj: unknown): KeywordMetrics | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  const rec = obj as Record<string, unknown>
  const info =
    rec.keyword_info && typeof rec.keyword_info === 'object'
      ? (rec.keyword_info as Record<string, unknown>)
      : undefined
  const props =
    rec.keyword_properties && typeof rec.keyword_properties === 'object'
      ? (rec.keyword_properties as Record<string, unknown>)
      : undefined

  const rawVol = rec.search_volume ?? rec.searchVolume ?? rec.volume ?? info?.search_volume ?? info?.searchVolume
  const rawKd =
    rec.keyword_difficulty ??
    rec.keywordDifficulty ??
    rec.kd ??
    rec.difficulty ??
    props?.keyword_difficulty ??
    props?.keywordDifficulty
  const rawCpc = rec.cpc_usd ?? rec.cpcUsd ?? rec.cpc ?? info?.cpc
  const rawComp = rec.competition ?? info?.competition
  const rawCompLevel = rec.competition_level ?? rec.competitionLevel ?? info?.competition_level ?? info?.competitionLevel
  const rawIntent =
    rec.main_intent ?? rec.mainIntent ?? rec.search_intent ?? rec.searchIntent ?? rec.intent

  const metrics: KeywordMetrics = {}
  const vol = parseStrictFiniteNumber(rawVol)
  if (vol !== undefined) {
    metrics.search_volume = vol
  }
  const kd = parseStrictFiniteNumber(rawKd)
  if (kd !== undefined) {
    metrics.keyword_difficulty = kd
  }
  const cpc = parseStrictFiniteNumber(rawCpc)
  if (cpc !== undefined) {
    metrics.cpc_usd = cpc
  }
  const comp = parseStrictFiniteNumber(rawComp)
  if (comp !== undefined) {
    metrics.competition = comp
  }
  if (typeof rawCompLevel === 'string' && rawCompLevel.trim()) {
    metrics.competition_level = rawCompLevel.trim().toUpperCase()
  }
  if (typeof rawIntent === 'string' && rawIntent.trim()) {
    metrics.main_intent = rawIntent.trim().toLowerCase()
  }
  return Object.keys(metrics).length > 0 ? metrics : undefined
}

const cachedOpenSeoProjectIdByUrl = new Map<string, string>()

function parseOpenSeoMcpPayload(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim()
  if (!trimmed) return null

  const candidateJsonStrings: string[] = []
  if (trimmed.startsWith('{')) {
    candidateJsonStrings.push(trimmed)
  } else if (/^data:/m.test(trimmed)) {
    const blocks = trimmed.split(/\r?\n\r?\n/)
    for (const block of blocks) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
      if (dataLines.length > 0) {
        const joined = dataLines.join('\n').trim()
        if (joined.startsWith('{')) {
          candidateJsonStrings.push(joined)
        }
      }
    }
    if (candidateJsonStrings.length === 0) {
      const fallbackLines = trimmed
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .filter((line) => line.startsWith('{'))
      candidateJsonStrings.push(...fallbackLines)
    }
  } else {
    return null
  }

  for (let idx = candidateJsonStrings.length - 1; idx >= 0; idx--) {
    let parsed: {
      error?: unknown
      result?: {
        isError?: boolean
        structuredContent?: Record<string, unknown>
        content?: Array<{ text?: string }>
      }
    }
    try {
      parsed = JSON.parse(candidateJsonStrings[idx]!) as typeof parsed
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    if (parsed.error === undefined && parsed.result === undefined) continue
    if (parsed.error || parsed.result?.isError) return null
    if (parsed.result?.structuredContent && typeof parsed.result.structuredContent === 'object') {
      return parsed.result.structuredContent
    }
    if (Array.isArray(parsed.result?.content)) {
      for (const item of parsed.result.content) {
        const text = item?.text
        if (typeof text === 'string' && text.trim().startsWith('{')) {
          try {
            const parsedContent = JSON.parse(text) as unknown
            if (parsedContent && typeof parsedContent === 'object' && !Array.isArray(parsedContent)) {
              return parsedContent as Record<string, unknown>
            }
          } catch {
            // continue checking remaining content blocks
          }
        }
      }
    }
    return null
  }
  return null
}

const OPENSEO_NO_FALLBACK_HTTP_STATUSES = new Set([401, 402, 429])

function createOpenSeoMcpClient(
  cfg: QuantitativeSeoConfig,
  timeoutMs: number,
  fetchImpl: FetchLike,
): {
  mcpUrl: string
  getLastHttpStatus: () => number | undefined
  callTool: (name: string, args: Record<string, unknown>, customTimeoutMs?: number) => Promise<Record<string, unknown> | null>
  resolveProjectId: () => Promise<string | undefined>
} | null {
  if (cfg.provider !== 'openseo' || !cfg.openseoUrl || !cfg.openseoKey) return null
  const mcpUrl = cfg.openseoUrl.endsWith('/mcp') ? cfg.openseoUrl : `${cfg.openseoUrl}/mcp`
  const keyHash = createHash('sha256').update(cfg.openseoKey).digest('hex').slice(0, 12)
  const projectCacheKey = `${mcpUrl}#${keyHash}`
  let lastHttpStatus: number | undefined
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${cfg.openseoKey}`,
    'x-api-key': cfg.openseoKey,
    'user-agent': USER_AGENT,
  }
  const callTool = async (name: string, args: Record<string, unknown>, customTimeoutMs = timeoutMs) => {
    const res = await fetchWithTimeout(
      mcpUrl,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      },
      customTimeoutMs,
      fetchImpl,
    )
    lastHttpStatus = res.status
    if (!res.ok) return null
    const bodyText = await readResponseTextWithTimeout(res, customTimeoutMs)
    return parseOpenSeoMcpPayload(bodyText)
  }
  const resolveProjectId = async (): Promise<string | undefined> => {
    let projectId = cachedOpenSeoProjectIdByUrl.get(projectCacheKey)
    if (!projectId) {
      const projPayload = await callTool('list_projects', {}, Math.max(timeoutMs, 10_000))
      const projects = Array.isArray(projPayload?.projects) ? projPayload.projects : []
      const firstValid = projects.find(
        (p): p is { id: string } =>
          Boolean(p && typeof p === 'object' && typeof (p as Record<string, unknown>).id === 'string'),
      )
      if (!firstValid) return undefined
      projectId = firstValid.id
      cachedOpenSeoProjectIdByUrl.set(projectCacheKey, projectId)
    }
    return projectId
  }
  return {
    mcpUrl,
    getLastHttpStatus: () => lastHttpStatus,
    callTool,
    resolveProjectId,
  }
}

const OPENSEO_KEYWORDS_BATCH_LIMIT = 700

export function parseDiscoverKeywordsInput(opts: {
  queriesRaw?: string
  filePath?: string
  positionals?: string[]
}): string[] {
  const chunks: string[] = []
  if (opts.queriesRaw) {
    chunks.push(opts.queriesRaw)
  }
  if (opts.filePath) {
    const content = readFileSync(opts.filePath, 'utf8')
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      chunks.push(trimmed)
    }
  }
  if (chunks.length === 0 && opts.positionals && opts.positionals.length > 0) {
    chunks.push(opts.positionals.join(','))
  }

  const deduped: string[] = []
  const seen = new Set<string>()
  for (const chunk of chunks) {
    for (const part of chunk.split(/[,\n;]+/)) {
      const cleaned = part.trim()
      if (!cleaned) continue
      const key = cleaned.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(cleaned)
    }
  }
  return deduped
}

async function fetchOpenSeoMcpKeywordMetricsBatch(
  cfg: QuantitativeSeoConfig,
  keywords: string[],
  opts: {
    locationCode: number
    languageCode: string
    timeoutMs: number
    fetchImpl: FetchLike
  },
): Promise<{
  ok: boolean
  byKeyword: Map<string, KeywordMetrics>
  mcpCalls: number
  creditsCharged?: number
  creditsRemaining?: number
  reason?: string
}> {
  const byKeyword = new Map<string, KeywordMetrics>()
  if (keywords.length === 0) {
    return { ok: true, byKeyword, mcpCalls: 0 }
  }
  const client = createOpenSeoMcpClient(cfg, opts.timeoutMs, opts.fetchImpl)
  if (!client) {
    return { ok: false, byKeyword, mcpCalls: 0, reason: 'missing_openseo_credentials' }
  }
  const projectId = await client.resolveProjectId()
  if (!projectId) {
    return { ok: false, byKeyword, mcpCalls: 0, reason: 'missing_openseo_project' }
  }

  let mcpCalls = 0
  let creditsChargedTotal = 0
  let hasCreditsCharged = false
  let creditsRemaining: number | undefined

  for (let i = 0; i < keywords.length; i += OPENSEO_KEYWORDS_BATCH_LIMIT) {
    const batch = keywords.slice(i, i + OPENSEO_KEYWORDS_BATCH_LIMIT)
    mcpCalls += 1
    const metricsPayload = await client.callTool(
      'get_keyword_metrics',
      {
        projectId,
        keywords: batch,
        locationCode: opts.locationCode,
        languageCode: opts.languageCode,
        includeMonthlyTrends: false,
        includeClickstreamData: false,
      },
      opts.timeoutMs,
    )
    if (!metricsPayload) {
      return {
        ok: false,
        byKeyword,
        mcpCalls,
        ...(hasCreditsCharged ? { creditsCharged: creditsChargedTotal } : {}),
        ...(creditsRemaining !== undefined ? { creditsRemaining } : {}),
        reason: 'openseo_mcp_failed',
      }
    }
    const rows = Array.isArray(metricsPayload.keywords) ? metricsPayload.keywords : []
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const rec = row as Record<string, unknown>
      const kw = typeof rec.keyword === 'string' ? rec.keyword.trim().toLowerCase() : ''
      if (!kw) continue
      const extracted = extractOptionalMetrics(rec)
      if (extracted) {
        byKeyword.set(kw, extracted)
      }
    }
    const meta =
      metricsPayload.meta && typeof metricsPayload.meta === 'object'
        ? (metricsPayload.meta as Record<string, unknown>)
        : undefined
    const charged = parseStrictFiniteNumber(meta?.creditsCharged ?? meta?.credits_charged)
    if (charged !== undefined) {
      creditsChargedTotal += charged
      hasCreditsCharged = true
    }
    const remaining = parseStrictFiniteNumber(meta?.creditsRemaining ?? meta?.credits_remaining)
    if (remaining !== undefined) {
      creditsRemaining = remaining
    }
  }

  return {
    ok: true,
    byKeyword,
    mcpCalls,
    ...(hasCreditsCharged ? { creditsCharged: creditsChargedTotal } : {}),
    ...(creditsRemaining !== undefined ? { creditsRemaining } : {}),
  }
}

async function fetchConsoleManagedKeywordMetricsBatch(
  keywords: string[],
  opts: {
    locationCode: number
    languageCode: string
    timeoutMs: number
    fetchImpl: FetchLike
    consoleOpts?: ResolveConsoleConnectionOptions
  },
): Promise<{
  ok: boolean
  byKeyword: Map<string, KeywordMetrics>
  batches: number
  creditsCharged?: number
  creditsRemaining?: number
  reason?: string
}> {
  const byKeyword = new Map<string, KeywordMetrics>()
  if (keywords.length === 0) {
    return { ok: true, byKeyword, batches: 0 }
  }

  let conn
  try {
    conn = resolveConsoleConnection(opts.consoleOpts ?? {})
  } catch {
    return { ok: false, byKeyword, batches: 0, reason: 'missing_console_credentials' }
  }
  if (!conn.token) {
    return { ok: false, byKeyword, batches: 0, reason: 'missing_console_credentials' }
  }

  let batches = 0
  let creditsChargedTotal = 0
  let hasCreditsCharged = false
  let creditsRemaining: number | undefined

  for (let i = 0; i < keywords.length; i += MANAGED_KEYWORD_METRICS_BATCH_SIZE) {
    const batch = keywords.slice(i, i + MANAGED_KEYWORD_METRICS_BATCH_SIZE)
    batches += 1
    try {
      const payload = await consoleFetchJson<Record<string, unknown>>(
        conn,
        controlApiPath('/discover/keyword-metrics'),
        {
          method: 'POST',
          timeoutMs: opts.timeoutMs,
          fetchImpl: opts.fetchImpl,
          body: {
            keywords: batch,
            location_code: opts.locationCode,
            language_code: opts.languageCode,
          },
        },
      )
      const rows = Array.isArray(payload.metrics)
        ? payload.metrics
        : Array.isArray(payload.keywords)
          ? payload.keywords
          : []
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue
        const rec = row as Record<string, unknown>
        const kw = typeof rec.keyword === 'string' ? rec.keyword.trim().toLowerCase() : ''
        if (!kw) continue
        const extracted = extractOptionalMetrics(rec)
        if (extracted) {
          byKeyword.set(kw, extracted)
        }
      }
      const charged = parseStrictFiniteNumber(payload.credits_charged ?? payload.creditsCharged)
      if (charged !== undefined) {
        creditsChargedTotal += charged
        hasCreditsCharged = true
      }
      const remaining = parseStrictFiniteNumber(payload.credits_remaining ?? payload.creditsRemaining)
      if (remaining !== undefined) {
        creditsRemaining = remaining
      }
    } catch (err) {
      return {
        ok: false,
        byKeyword,
        batches,
        ...(hasCreditsCharged ? { creditsCharged: creditsChargedTotal } : {}),
        ...(creditsRemaining !== undefined ? { creditsRemaining } : {}),
        reason: `console_managed_keyword_metrics_error:${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  return {
    ok: true,
    byKeyword,
    batches,
    ...(hasCreditsCharged ? { creditsCharged: creditsChargedTotal } : {}),
    ...(creditsRemaining !== undefined ? { creditsRemaining } : {}),
  }
}

export async function lookupKeywordsWithCache(opts: {
  keywords: string[]
  locationCode?: number
  languageCode?: string
  cacheDir?: string
  cacheTtlHours?: number
  timeoutMs?: number
  offline?: boolean
  noCache?: boolean
  dryRun?: boolean
  managed?: boolean
  fetchImpl?: FetchLike
  consoleOpts?: ResolveConsoleConnectionOptions
}): Promise<DiscoverKeywordsReport> {
  const startedAt = Date.now()
  const locationCode =
    typeof opts.locationCode === 'number' && Number.isFinite(opts.locationCode) && opts.locationCode > 0
      ? Math.trunc(opts.locationCode)
      : 2840
  const languageCode = (opts.languageCode?.trim() || 'en').toLowerCase()
  const ttlHours =
    typeof opts.cacheTtlHours === 'number' && Number.isFinite(opts.cacheTtlHours) && opts.cacheTtlHours > 0
      ? opts.cacheTtlHours
      : 24
  const ttlMs = ttlHours * 3600 * 1000
  const cacheDir = opts.cacheDir
    ? resolve(opts.cacheDir)
    : join(resolveHomeDir(), '.config', 'aisaas', 'cache', 'keywords')
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 15_000
  const fetchImpl = opts.fetchImpl ?? fetch

  const cacheFileFor = (keyword: string): string => {
    const cacheKey = createHash('sha256')
      .update(`${locationCode}:${languageCode}:${keyword.trim().toLowerCase()}`)
      .digest('hex')
      .slice(0, 16)
    return join(cacheDir, `kw-${cacheKey}.json`)
  }

  const cachedByKey = new Map<string, KeywordMetrics>()
  const uncached: string[] = []
  const seenUncached = new Set<string>()

  for (const kw of opts.keywords) {
    const normalized = kw.trim().toLowerCase()
    let hit: KeywordMetrics | undefined
    if (!opts.noCache) {
      const cacheFile = cacheFileFor(kw)
      if (existsSync(cacheFile)) {
        try {
          const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
            keyword?: string
            location_code?: number
            language_code?: string
            cached_at?: number
            metrics?: KeywordMetrics
          }
          const matchesKeyword =
            typeof parsed.keyword === 'string' && parsed.keyword.trim().toLowerCase() === normalized
          const matchesLocale =
            (parsed.location_code === undefined || parsed.location_code === locationCode) &&
            (parsed.language_code === undefined ||
              parsed.language_code.trim().toLowerCase() === languageCode)
          if (
            matchesKeyword &&
            matchesLocale &&
            typeof parsed.cached_at === 'number' &&
            Number.isFinite(parsed.cached_at) &&
            Date.now() - parsed.cached_at < ttlMs &&
            parsed.metrics
          ) {
            hit = parsed.metrics
          }
        } catch {
          // ignore corrupt cache
        }
      }
    }
    if (hit) {
      cachedByKey.set(normalized, hit)
    } else if (!seenUncached.has(normalized)) {
      seenUncached.add(normalized)
      uncached.push(kw)
    }
  }

  let fetchedByKey = new Map<string, KeywordMetrics>()
  let mcpCalls = 0
  let degraded = false
  let degradeReason: string | undefined
  const billingMode: 'byok' | 'platform_managed' = opts.managed ? 'platform_managed' : 'byok'
  let provider: 'openseo' | 'console_managed' | undefined =
    opts.managed ? 'console_managed' : cachedByKey.size > 0 ? 'openseo' : undefined
  let creditsCharged: number | undefined
  let creditsRemaining: number | undefined
  let costEstimate: CreditPreflightEstimate | undefined

  const resolveWalletForPreflight = async () => {
    if (opts.offline || !opts.managed) {
      return unavailableWallet(opts.offline ? 'offline_mode' : 'byok_mode')
    }
    try {
      const conn = resolveConsoleConnection(opts.consoleOpts ?? {})
      if (!conn.token) return unavailableWallet('not_configured')
      return await probeConsoleWalletBalance(conn, {
        fetchImpl,
        timeoutMs: Math.min(timeoutMs, 2500),
      })
    } catch {
      return unavailableWallet('not_configured')
    }
  }

  if (uncached.length > 0) {
    if (opts.offline) {
      degraded = true
      degradeReason = 'offline_mode_cache_miss'
      costEstimate = buildDiscoverKeywordsCreditPreflight({
        uncachedCount: uncached.length,
        billingMode,
        wallet: unavailableWallet('offline_mode'),
        dryRun: Boolean(opts.dryRun),
      })
    } else if (opts.dryRun) {
      const wallet = opts.managed ? await resolveWalletForPreflight() : unavailableWallet('byok_mode')
      costEstimate = buildDiscoverKeywordsCreditPreflight({
        uncachedCount: uncached.length,
        billingMode,
        wallet,
        dryRun: true,
      })
      degraded = true
      if (opts.managed) {
        const batches = Math.ceil(uncached.length / MANAGED_KEYWORD_METRICS_BATCH_SIZE)
        degradeReason = `dry_run_cache_miss: ${uncached.length} keyword(s) would require ${batches} Platform-Managed keyword-metrics batch${batches === 1 ? '' : 'es'} (${costEstimate.estimated_credits} cr @ 1 cr / batch <= ${MANAGED_KEYWORD_METRICS_BATCH_SIZE} keywords)`
      } else {
        // Dry-run never spends OpenSEO credits: report the cache miss + BYOK 0 cr vs Managed comparison.
        const batchCalls = Math.ceil(uncached.length / OPENSEO_KEYWORDS_BATCH_LIMIT)
        const managedBatches = Math.ceil(uncached.length / MANAGED_KEYWORD_METRICS_BATCH_SIZE)
        degradeReason = `dry_run_cache_miss: ${uncached.length} keyword(s) would need ${batchCalls} OpenSEO get_keyword_metrics call${batchCalls === 1 ? '' : 's'} (BYOK: 0 cr; Platform-Managed --managed: ${managedBatches} cr @ 1 cr / batch <= ${MANAGED_KEYWORD_METRICS_BATCH_SIZE} keywords)`
      }
    } else if (opts.managed) {
      provider = 'console_managed'
      const wallet = await resolveWalletForPreflight()
      costEstimate = buildDiscoverKeywordsCreditPreflight({
        uncachedCount: uncached.length,
        billingMode: 'platform_managed',
        wallet,
        dryRun: false,
      })
      const batchRes = await fetchConsoleManagedKeywordMetricsBatch(uncached, {
        locationCode,
        languageCode,
        timeoutMs,
        fetchImpl,
        consoleOpts: opts.consoleOpts,
      })
      mcpCalls = batchRes.batches
      fetchedByKey = batchRes.byKeyword
      creditsCharged = batchRes.creditsCharged
      creditsRemaining = batchRes.creditsRemaining
      if (!batchRes.ok) {
        degraded = true
        degradeReason = batchRes.reason ?? 'console_managed_keyword_metrics_failed'
      }
      if (fetchedByKey.size > 0) {
        const now = Date.now()
        for (const kw of uncached) {
          const metrics = fetchedByKey.get(kw.trim().toLowerCase())
          if (!metrics) continue
          const cacheFile = cacheFileFor(kw)
          writeCacheFileSafely(cacheDir, cacheFile, {
            keyword: kw,
            location_code: locationCode,
            language_code: languageCode,
            provider: 'console_managed',
            cached_at: now,
            metrics,
          })
        }
      }
    } else {
      costEstimate = buildDiscoverKeywordsCreditPreflight({
        uncachedCount: uncached.length,
        billingMode: 'byok',
        wallet: unavailableWallet('byok_mode'),
        dryRun: false,
      })
      const quantConfig = await resolveQuantitativeSeoConfig(fetchImpl, opts.consoleOpts)
      if (!quantConfig || quantConfig.provider !== 'openseo') {
        degraded = true
        degradeReason = 'missing_openseo_credentials'
      } else {
        provider = 'openseo'
        try {
          const batchRes = await fetchOpenSeoMcpKeywordMetricsBatch(quantConfig, uncached, {
            locationCode,
            languageCode,
            timeoutMs,
            fetchImpl,
          })
          mcpCalls = batchRes.mcpCalls
          fetchedByKey = batchRes.byKeyword
          creditsCharged = batchRes.creditsCharged
          creditsRemaining = batchRes.creditsRemaining
          if (!batchRes.ok) {
            degraded = true
            degradeReason = batchRes.reason ?? 'openseo_mcp_failed'
          }
        } catch (err) {
          degraded = true
          degradeReason = `openseo_mcp_error:${err instanceof Error ? err.message : String(err)}`
        }
        if (!opts.dryRun && fetchedByKey.size > 0) {
          const now = Date.now()
          for (const kw of uncached) {
            const metrics = fetchedByKey.get(kw.trim().toLowerCase())
            if (!metrics) continue
            const cacheFile = cacheFileFor(kw)
            writeCacheFileSafely(cacheDir, cacheFile, {
              keyword: kw,
              location_code: locationCode,
              language_code: languageCode,
              provider: 'openseo',
              cached_at: now,
              metrics,
            })
          }
        }
      }
    }
  } else {
    costEstimate = buildDiscoverKeywordsCreditPreflight({
      uncachedCount: 0,
      billingMode,
      wallet: unavailableWallet('cache_hit'),
      dryRun: Boolean(opts.dryRun),
    })
  }

  let cacheHitCount = 0
  let fetchedCount = 0
  let missingCount = 0
  const rows: DiscoverKeywordMetricsRow[] = opts.keywords.map((kw) => {
    const normalized = kw.trim().toLowerCase()
    const cachedMetrics = cachedByKey.get(normalized)
    if (cachedMetrics) {
      cacheHitCount += 1
      return {
        keyword: kw,
        cache_hit: true,
        ...cachedMetrics,
        metrics: cachedMetrics,
      }
    }
    const fetchedMetrics = fetchedByKey.get(normalized)
    if (fetchedMetrics) {
      fetchedCount += 1
      return {
        keyword: kw,
        cache_hit: false,
        ...fetchedMetrics,
        metrics: fetchedMetrics,
      }
    }
    missingCount += 1
    return {
      keyword: kw,
      cache_hit: false,
    }
  })

  return {
    ...(provider ? { provider } : {}),
    billing_mode: billingMode,
    location_code: locationCode,
    language_code: languageCode,
    total: rows.length,
    fetched_count: fetchedCount,
    cache_hit_count: cacheHitCount,
    missing_count: missingCount,
    mcp_calls: mcpCalls,
    elapsed_ms: Math.max(0, Date.now() - startedAt),
    degraded,
    ...(degradeReason ? { degrade_reason: degradeReason } : {}),
    ...(creditsCharged !== undefined ? { credits_charged: creditsCharged } : {}),
    ...(creditsRemaining !== undefined ? { credits_remaining: creditsRemaining } : {}),
    ...(costEstimate ? { cost_estimate: costEstimate } : {}),
    keywords: rows,
  }
}

async function fetchOpenSeoMcpKeywordMetrics(
  cfg: QuantitativeSeoConfig,
  query: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<{ checked: boolean; metrics?: KeywordMetrics }> {
  const client = createOpenSeoMcpClient(cfg, timeoutMs, fetchImpl)
  if (!client) return { checked: false }
  const projectId = await client.resolveProjectId()
  if (!projectId) return { checked: false }

  const metricsPayload = await client.callTool('get_keyword_metrics', {
    projectId,
    keywords: [query],
    locationCode: 2840,
    languageCode: 'en',
    includeMonthlyTrends: false,
    includeClickstreamData: false,
  })
  if (!metricsPayload) return { checked: false }
  const rows = Array.isArray(metricsPayload.keywords) ? metricsPayload.keywords : []
  const exact =
    rows.find(
      (r) =>
        r &&
        typeof r === 'object' &&
        String((r as Record<string, unknown>).keyword ?? '').toLowerCase() === query.trim().toLowerCase(),
    ) ?? rows[0]
  return { checked: true, metrics: extractOptionalMetrics(exact) }
}

async function fetchOpenSeoMcpSerp(
  cfg: QuantitativeSeoConfig,
  query: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<{
  results: SerpResultItem[]
  keyword_metrics?: KeywordMetrics
  cnPortalFiltered: number
  abortRestFallback?: boolean
} | null> {
  const client = createOpenSeoMcpClient(cfg, Math.max(timeoutMs, 25_000), fetchImpl)
  if (!client) return null
  const projectId = await client.resolveProjectId()
  if (!projectId) {
    const status = client.getLastHttpStatus()
    if (status !== undefined && OPENSEO_NO_FALLBACK_HTTP_STATUSES.has(status)) {
      return { results: [], cnPortalFiltered: 0, abortRestFallback: true }
    }
    return null
  }

  const serpPayload = await client.callTool(
    'get_serp_results',
    {
      projectId,
      queries: [{ keyword: query, locationCode: 2840, languageCode: 'en' }],
      depth: 10,
    },
    Math.max(timeoutMs, 25_000),
  )
  if (!serpPayload) {
    const status = client.getLastHttpStatus()
    if (status !== undefined && OPENSEO_NO_FALLBACK_HTTP_STATUSES.has(status)) {
      return { results: [], cnPortalFiltered: 0, abortRestFallback: true }
    }
    return null
  }

  let rawList: unknown[] = []
  if (Array.isArray(serpPayload.results)) {
    const matchedGroup =
      serpPayload.results.find(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          Array.isArray((entry as Record<string, unknown>).items) &&
          String((entry as Record<string, unknown>).keyword ?? '').toLowerCase() === query.trim().toLowerCase(),
      ) ??
      serpPayload.results.find(
        (entry) => entry && typeof entry === 'object' && Array.isArray((entry as Record<string, unknown>).items),
      )
    if (matchedGroup && typeof matchedGroup === 'object' && Array.isArray((matchedGroup as Record<string, unknown>).items)) {
      rawList = (matchedGroup as Record<string, unknown>).items as unknown[]
    } else {
      rawList = serpPayload.results
    }
  } else if (Array.isArray(serpPayload.items)) {
    rawList = serpPayload.items
  } else if (Array.isArray(serpPayload.organic)) {
    rawList = serpPayload.organic
  }

  const results: SerpResultItem[] = []
  const seen = new Set<string>()
  const stats: SerpParseStats = { cnPortalFiltered: 0 }
  for (const row of rawList) {
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    if (typeof r.type === 'string' && r.type !== 'organic') continue
    const url = typeof r.url === 'string' ? r.url : ''
    const title = typeof r.title === 'string' ? r.title : ''
    const domain = typeof r.domain === 'string' ? r.domain : undefined
    if ((url || domain) && title) {
      pushOrganicSerpItem(results, seen, url, title, query, undefined, domain, { stats })
    }
  }
  if (results.length === 0) return null
  const keywordMetrics = extractOptionalMetrics(serpPayload.metrics ?? serpPayload.keyword_metrics)
  return {
    results,
    cnPortalFiltered: stats.cnPortalFiltered,
    ...(keywordMetrics ? { keyword_metrics: keywordMetrics } : {}),
  }
}

async function queryQuantitativeSerpProvider(
  cfg: QuantitativeSeoConfig,
  query: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<{
  provider: 'openseo' | 'dataforseo'
  results: SerpResultItem[]
  keyword_metrics?: KeywordMetrics
  cnPortalFiltered: number
} | null> {
  if (cfg.provider === 'openseo' && cfg.openseoUrl && cfg.openseoKey) {
    // 1. Primary path: OpenSEO MCP /mcp tools/call get_serp_results
    try {
      const mcpSerp = await fetchOpenSeoMcpSerp(cfg, query, timeoutMs, fetchImpl)
      if (mcpSerp?.abortRestFallback) {
        return null
      }
      if (mcpSerp && mcpSerp.results.length > 0) {
        return {
          provider: 'openseo',
          results: mcpSerp.results,
          cnPortalFiltered: mcpSerp.cnPortalFiltered,
          ...(mcpSerp.keyword_metrics ? { keyword_metrics: mcpSerp.keyword_metrics } : {}),
        }
      }
    } catch {
      // fall through to legacy REST fallback for custom proxies/tests
    }

    // 2. Legacy REST fallback (custom self-hosted REST adapters)
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${cfg.openseoKey}`,
      'x-api-key': cfg.openseoKey,
      'user-agent': USER_AGENT,
    }
    const [serpSettled, metricsSettled] = await Promise.allSettled([
      fetchWithTimeout(
        `${cfg.openseoUrl}/serp`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ query, keyword: query, queries: [query], location_code: 2840, language_code: 'en', depth: 10 }),
        },
        timeoutMs,
        fetchImpl,
      ),
      fetchWithTimeout(
        `${cfg.openseoUrl}/keywords/metrics`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ keyword: query, keywords: [query], location_code: 2840, language_code: 'en' }),
        },
        timeoutMs,
        fetchImpl,
      ),
    ])

    if (serpSettled.status !== 'fulfilled' || !serpSettled.value.ok) return null
    const sText = await readResponseTextWithTimeout(serpSettled.value, timeoutMs)
    const sJson = JSON.parse(sText) as Record<string, unknown>
    const rawList =
      (Array.isArray(sJson.results) ? sJson.results : undefined) ??
      (Array.isArray(sJson.items) ? sJson.items : undefined) ??
      (Array.isArray(sJson.organic) ? sJson.organic : undefined) ??
      []

    const results: SerpResultItem[] = []
    const seen = new Set<string>()
    const stats: SerpParseStats = { cnPortalFiltered: 0 }
    for (const row of rawList) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, unknown>
      if (typeof r.type === 'string' && r.type !== 'organic') continue
      const url = typeof r.url === 'string' ? r.url : ''
      const title = typeof r.title === 'string' ? r.title : ''
      const domain = typeof r.domain === 'string' ? r.domain : undefined
      if ((url || domain) && title) {
        pushOrganicSerpItem(results, seen, url, title, query, undefined, domain, { stats })
      }
    }
    if (results.length === 0) return null

    let keywordMetrics = extractOptionalMetrics(sJson.metrics ?? sJson.keyword_metrics)
    if (!keywordMetrics && metricsSettled.status === 'fulfilled' && metricsSettled.value.ok) {
      try {
        const mText = await readResponseTextWithTimeout(metricsSettled.value, timeoutMs)
        const mJson = JSON.parse(mText) as Record<string, unknown>
        const firstRow =
          (Array.isArray(mJson.metrics) ? mJson.metrics[0] : undefined) ??
          (Array.isArray(mJson.keywords) ? mJson.keywords[0] : undefined) ??
          (Array.isArray(mJson.items) ? mJson.items[0] : undefined) ??
          (Array.isArray(mJson.data) ? mJson.data[0] : undefined) ??
          mJson
        keywordMetrics = extractOptionalMetrics(firstRow)
      } catch {
        // optional metrics
      }
    }
    return {
      provider: 'openseo',
      results,
      cnPortalFiltered: stats.cnPortalFiltered,
      ...(keywordMetrics ? { keyword_metrics: keywordMetrics } : {}),
    }
  }

  if (cfg.provider === 'dataforseo' && cfg.dataforseoLogin && cfg.dataforseoPassword) {
    const basic = Buffer.from(`${cfg.dataforseoLogin}:${cfg.dataforseoPassword}`).toString('base64')
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Basic ${basic}`,
    }
    const [serpSettled, metricsSettled] = await Promise.allSettled([
      fetchWithTimeout(
        'https://api.dataforseo.com/v3/serp/google/organic/live/regular',
        {
          method: 'POST',
          headers,
          body: JSON.stringify([{ keyword: query, location_code: 2840, language_code: 'en', depth: 10 }]),
        },
        timeoutMs,
        fetchImpl,
      ),
      fetchWithTimeout(
        'https://api.dataforseo.com/v3/dataforseo_labs/google/keyword_overview/live',
        {
          method: 'POST',
          headers,
          body: JSON.stringify([{ keywords: [query], location_code: 2840, language_code: 'en' }]),
        },
        timeoutMs,
        fetchImpl,
      ),
    ])

    if (serpSettled.status !== 'fulfilled' || !serpSettled.value.ok) return null
    const sText = await readResponseTextWithTimeout(serpSettled.value, timeoutMs)
    const sJson = JSON.parse(sText) as {
      tasks?: Array<{ result?: Array<{ items?: Array<Record<string, unknown>> }> }>
    }
    const rawItems = sJson.tasks?.[0]?.result?.[0]?.items ?? []
    const results: SerpResultItem[] = []
    const seen = new Set<string>()
    const stats: SerpParseStats = { cnPortalFiltered: 0 }
    for (const item of rawItems) {
      if (item.type && item.type !== 'organic') continue
      const url = typeof item.url === 'string' ? item.url : ''
      const title = typeof item.title === 'string' ? item.title : ''
      const domain = typeof item.domain === 'string' ? item.domain : undefined
      if ((url || domain) && title) {
        pushOrganicSerpItem(results, seen, url, title, query, undefined, domain, { stats })
      }
    }
    if (results.length === 0) return null

    let keywordMetrics: KeywordMetrics | undefined
    if (metricsSettled.status === 'fulfilled' && metricsSettled.value.ok) {
      try {
        const mText = await readResponseTextWithTimeout(metricsSettled.value, timeoutMs)
        const mJson = JSON.parse(mText) as {
          tasks?: Array<{ result?: Array<Record<string, unknown>> }>
        }
        const res0 = mJson.tasks?.[0]?.result?.[0]
        const item0 = Array.isArray(res0?.items) ? res0.items[0] : res0
        keywordMetrics = extractOptionalMetrics(item0)
      } catch {
        // optional metrics
      }
    }
    return {
      provider: 'dataforseo',
      results,
      cnPortalFiltered: stats.cnPortalFiltered,
      ...(keywordMetrics ? { keyword_metrics: keywordMetrics } : {}),
    }
  }

  return null
}

export async function probeSerpWithCache(opts: {
  query: string
  dir?: string
  cacheDir?: string
  cacheTtlHours?: number
  timeoutMs?: number
  offline?: boolean
  noCache?: boolean
  dryRun?: boolean
  fetchImpl?: FetchLike
  consoleOpts?: ResolveConsoleConnectionOptions
}): Promise<{
  query: string
  provider?: string
  cache_hit: boolean
  degraded: boolean
  serp_degraded: boolean
  degrade_reason?: string
  serp_degradation_reason?: string
  warning?: string
  results: SerpResultItem[]
  serp_weakness_score: number
  free_incumbent_killers: FreeIncumbentKillersReport
  keyword_metrics?: KeywordMetrics
}> {
  const ttlHours =
    typeof opts.cacheTtlHours === 'number' && Number.isFinite(opts.cacheTtlHours) && opts.cacheTtlHours > 0
      ? opts.cacheTtlHours
      : 24
  const ttlMs = ttlHours * 3600 * 1000
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 6000
  const cacheDir = opts.cacheDir
    ? resolve(opts.cacheDir)
    : opts.dir
      ? resolve(opts.dir, '.aisaas', 'cache', 'discover')
      : join(resolveHomeDir(), '.config', 'aisaas', 'cache', 'serp')
  const normalizedQuery = opts.query.trim().toLowerCase()
  const cacheKey = createHash('sha256').update(normalizedQuery).digest('hex').slice(0, 16)
  const cacheFile = join(cacheDir, `serp-${cacheKey}.json`)

  if (!opts.noCache && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
        query?: string
        cached_at?: number
        provider?: string
        results?: SerpResultItem[]
        keyword_metrics?: KeywordMetrics
        metrics_checked?: boolean
      }
      const matchesQuery =
        typeof cached.query === 'string' && cached.query.trim().toLowerCase() === normalizedQuery
      if (
        matchesQuery &&
        typeof cached.cached_at === 'number' &&
        Number.isFinite(cached.cached_at) &&
        Date.now() - cached.cached_at < ttlMs &&
        Array.isArray(cached.results)
      ) {
        const normalizedResults = cached.results.map((r) => ({
          ...r,
          kind: classifySerpDomain(r.domain, opts.query, r.url),
        }))
        const quality = assessSerpQuality(normalizedResults, opts.query)
        if (!quality.degraded || opts.offline || opts.dryRun) {
          let keywordMetrics = cached.keyword_metrics
          if (!keywordMetrics && !cached.metrics_checked && !opts.offline && !opts.dryRun) {
            const fetchImpl = opts.fetchImpl ?? fetch
            try {
              const quantConfig = await resolveQuantitativeSeoConfig(fetchImpl, opts.consoleOpts)
              if (quantConfig?.provider === 'openseo') {
                const metricsRes = await fetchOpenSeoMcpKeywordMetrics(
                  quantConfig,
                  opts.query,
                  Math.max(timeoutMs, 10_000),
                  fetchImpl,
                )
                keywordMetrics = metricsRes.metrics
                if (metricsRes.checked) {
                  writeCacheFileSafely(cacheDir, cacheFile, {
                    ...cached,
                    query: opts.query,
                    metrics_checked: true,
                    ...(keywordMetrics ? { keyword_metrics: keywordMetrics } : {}),
                  })
                }
              }
            } catch {
              // non-fatal; return cached SERP without metrics
            }
          }
          return {
            query: opts.query,
            ...(cached.provider ? { provider: cached.provider } : {}),
            cache_hit: true,
            degraded: quality.degraded,
            serp_degraded: quality.degraded,
            ...(quality.reason
              ? { degrade_reason: quality.reason, serp_degradation_reason: quality.reason }
              : {}),
            ...(quality.warning ? { warning: quality.warning } : {}),
            results: normalizedResults,
            serp_weakness_score: quality.effective_weakness_score,
            free_incumbent_killers: detectFreeIncumbentKillers(normalizedResults),
            ...(keywordMetrics ? { keyword_metrics: keywordMetrics } : {}),
          }
        }
      }
    } catch {
      // ignore corrupt cache
    }
  }

  if (opts.offline) {
    return {
      query: opts.query,
      cache_hit: false,
      degraded: true,
      serp_degraded: true,
      degrade_reason: 'offline_mode_cache_miss',
      serp_degradation_reason: 'offline_mode_cache_miss',
      results: [],
      serp_weakness_score: 0,
      free_incumbent_killers: detectFreeIncumbentKillers([]),
    }
  }

  if (opts.dryRun) {
    return {
      query: opts.query,
      cache_hit: false,
      degraded: true,
      serp_degraded: true,
      degrade_reason: 'dry_run_cache_miss',
      serp_degradation_reason: 'dry_run_cache_miss',
      results: [],
      serp_weakness_score: 0,
      free_incumbent_killers: detectFreeIncumbentKillers([]),
    }
  }

  const fetchImpl = opts.fetchImpl ?? fetch

  const quantConfig = await resolveQuantitativeSeoConfig(fetchImpl, opts.consoleOpts)
  let mcpKeywordMetrics: KeywordMetrics | undefined
  let mcpMetricsChecked = false
  if (quantConfig) {
    // 1. Instant OpenSEO MCP keyword metrics (<1s: Volume / KD / CPC)
    if (quantConfig.provider === 'openseo') {
      try {
        const metricsRes = await fetchOpenSeoMcpKeywordMetrics(
          quantConfig,
          opts.query,
          Math.max(timeoutMs, 10_000),
          fetchImpl,
        )
        mcpMetricsChecked = metricsRes.checked
        mcpKeywordMetrics = metricsRes.metrics
      } catch {
        // non-fatal; continue with SERP cascade
      }
    }
    try {
      const quant = await queryQuantitativeSerpProvider(quantConfig, opts.query, timeoutMs, fetchImpl)
      if (quant && quant.results.length > 0) {
        const mergedMetrics = quant.keyword_metrics ?? mcpKeywordMetrics
        const quality = assessSerpQuality(quant.results, opts.query, {
          cnPortalFilteredCount: quant.cnPortalFiltered,
        })
        if (!quality.degraded) {
          writeCacheFileSafely(cacheDir, cacheFile, {
            query: opts.query,
            provider: quant.provider,
            cached_at: Date.now(),
            results: quant.results,
            ...(mcpMetricsChecked ? { metrics_checked: true } : {}),
            ...(mergedMetrics ? { keyword_metrics: mergedMetrics } : {}),
          })
        }
        return {
          query: opts.query,
          provider: quant.provider,
          cache_hit: false,
          degraded: quality.degraded,
          serp_degraded: quality.degraded,
          ...(quality.reason
            ? { degrade_reason: quality.reason, serp_degradation_reason: quality.reason }
            : {}),
          ...(quality.warning ? { warning: quality.warning } : {}),
          results: quant.results,
          serp_weakness_score: quality.effective_weakness_score,
          free_incumbent_killers: detectFreeIncumbentKillers(quant.results),
          ...(mergedMetrics ? { keyword_metrics: mergedMetrics } : {}),
        }
      }
    } catch {
      // fall through to public zero-cost SERP cascade
    }
  }

  const browserHeaders = {
    'user-agent': BROWSER_USER_AGENT,
    'accept-language': 'en-US,en;q=0.9',
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  }

  const publicEngines: Array<{
    name: string
    request: () => Promise<Response>
    parse: (body: string, stats: SerpParseStats) => SerpResultItem[]
  }> = [
    {
      name: 'duckduckgo_lite',
      request: () =>
        fetchWithTimeout(
          'https://lite.duckduckgo.com/lite/',
          {
            method: 'POST',
            headers: {
              ...browserHeaders,
              'content-type': 'application/x-www-form-urlencoded',
              origin: 'https://lite.duckduckgo.com',
              referer: 'https://lite.duckduckgo.com/',
            },
            body: `q=${encodeURIComponent(opts.query)}&kl=us-en`,
          },
          timeoutMs,
          fetchImpl,
        ),
      parse: (body, stats) => parseDuckDuckGoHtml(body, opts.query, stats),
    },
    {
      name: 'brave_html',
      request: () =>
        fetchWithTimeout(
          `https://search.brave.com/search?q=${encodeURIComponent(opts.query)}&source=web&hl=en&gl=us`,
          { headers: browserHeaders },
          timeoutMs,
          fetchImpl,
        ),
      parse: (body, stats) => parseBraveSearchHtml(body, opts.query, stats),
    },
    {
      name: 'bing_rss',
      request: () =>
        fetchWithTimeout(
          `https://www.bing.com/search?q=${encodeURIComponent(opts.query)}&format=rss&setlang=en-US&cc=US&mkt=en-US&hl=en&gl=us`,
          {
            headers: {
              'user-agent': BROWSER_USER_AGENT,
              'accept-language': 'en-US,en;q=0.9',
              cookie: '_EDGE_S=mkt=en-US&ui=en-US',
              accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
            },
          },
          timeoutMs,
          fetchImpl,
        ),
      parse: (body, stats) => parseBingRss(body, opts.query, stats),
    },
    {
      name: 'yahoo_html',
      request: () =>
        fetchWithTimeout(
          `https://search.yahoo.com/search?p=${encodeURIComponent(opts.query)}&vl=lang_en&hl=en&gl=us&ei=UTF-8`,
          { headers: browserHeaders },
          timeoutMs,
          fetchImpl,
        ),
      parse: (body, stats) => parseYahooSearchHtml(body, opts.query, stats),
    },
    {
      name: 'bing_html',
      request: () =>
        fetchWithTimeout(
          `https://www.bing.com/search?q=${encodeURIComponent(opts.query)}&setlang=en-US&cc=US&mkt=en-US&hl=en&gl=us`,
          {
            headers: {
              ...browserHeaders,
              cookie: '_EDGE_S=mkt=en-US&ui=en-US',
            },
          },
          timeoutMs,
          fetchImpl,
        ),
      parse: (body, stats) => parseBingHtml(body, opts.query, stats),
    },
  ]

  const failureReasons: string[] = []
  let firstDegraded: {
    provider: string
    results: SerpResultItem[]
    quality: SerpQualityAssessment
  } | null = null

  for (const engine of publicEngines) {
    try {
      const res = await engine.request()
      if (res.status !== 200) {
        failureReasons.push(`${engine.name}:http_${res.status}`)
        continue
      }
      const body = await readResponseTextWithTimeout(res, timeoutMs)
      const parseStats: SerpParseStats = { cnPortalFiltered: 0 }
      const results = engine.parse(body, parseStats)
      if (results.length === 0 && parseStats.cnPortalFiltered === 0) {
        failureReasons.push(`${engine.name}:empty_or_challenge`)
        continue
      }
      const quality = assessSerpQuality(results, opts.query, {
        cnPortalFilteredCount: parseStats.cnPortalFiltered,
      })
      if (quality.degraded) {
        failureReasons.push(`${engine.name}:${quality.reason ?? 'degraded'}`)
        if (!firstDegraded) {
          firstDegraded = { provider: engine.name, results, quality }
        }
        continue
      }
      writeCacheFileSafely(cacheDir, cacheFile, {
        query: opts.query,
        provider: engine.name,
        cached_at: Date.now(),
        results,
        ...(mcpMetricsChecked ? { metrics_checked: true } : {}),
        ...(mcpKeywordMetrics ? { keyword_metrics: mcpKeywordMetrics } : {}),
      })
      return {
        query: opts.query,
        provider: engine.name,
        cache_hit: false,
        degraded: false,
        serp_degraded: false,
        results,
        serp_weakness_score: quality.effective_weakness_score,
        free_incumbent_killers: detectFreeIncumbentKillers(results),
        ...(mcpKeywordMetrics ? { keyword_metrics: mcpKeywordMetrics } : {}),
      }
    } catch (err) {
      failureReasons.push(`${engine.name}:${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (firstDegraded) {
    const reason = firstDegraded.quality.reason ?? 'dictionary_or_single_token_fallback'
    return {
      query: opts.query,
      provider: firstDegraded.provider,
      cache_hit: false,
      degraded: true,
      serp_degraded: true,
      degrade_reason: reason,
      serp_degradation_reason: reason,
      ...(firstDegraded.quality.warning ? { warning: firstDegraded.quality.warning } : {}),
      results: firstDegraded.results,
      serp_weakness_score: firstDegraded.quality.effective_weakness_score,
      free_incumbent_killers: detectFreeIncumbentKillers([]),
      ...(mcpKeywordMetrics ? { keyword_metrics: mcpKeywordMetrics } : {}),
    }
  }

  const finalReason = failureReasons.length > 0 ? failureReasons.join('; ') : 'empty_serp_or_challenge'
  return {
    query: opts.query,
    cache_hit: false,
    degraded: true,
    serp_degraded: true,
    degrade_reason: finalReason,
    serp_degradation_reason: finalReason,
    results: [],
    serp_weakness_score: 0,
    free_incumbent_killers: detectFreeIncumbentKillers([]),
    ...(mcpKeywordMetrics ? { keyword_metrics: mcpKeywordMetrics } : {}),
  }
}
