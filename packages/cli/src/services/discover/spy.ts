import { EXIT_CODES } from '@aisaaskit/contracts'
import { CliExecutionError } from '../../core/envelope.js'
import {
  type WafDetectionResult,
  type CompetitorSpyReport,
  type CompetitorMonetizationClassification,
  type CompetitorPricingSignals,
  type FetchLike,
  type CompetitorSpyBatchReport,
  MAX_BATCH_SPY_URLS,
  DEFAULT_SPY_BATCH_CONCURRENCY,
  MAX_SPY_BATCH_CONCURRENCY,
  type CompetitorSpyBatchItem,
  type CompetitorSpySeoGeo,
} from './types.js'
import {
  normalizeHostname,
  assertSafePublicHttpUrl,
  decodeHtmlEntities,
  fetchSafePublicUrl,
  DEFAULT_TIMEOUT_MS,
  runWithConcurrency,
} from './shared.js'
import { isFreeIncumbentKillerDomain } from './serp.js'

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'com.au',
  'net.au',
  'org.au',
  'com.cn',
  'net.cn',
  'org.cn',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.br',
  'co.in',
  'com.sg',
  'com.tw',
  'co.kr',
  'co.nz',
  'com.mx',
  'co.za',
  'com.hk',
  'vercel.app',
  'pages.dev',
  'github.io',
  'netlify.app',
])

function extractRegistrableDomain(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, '').replace(/^www\./, '')
  const parts = clean.split('.').filter(Boolean)
  if (parts.length <= 2) return clean
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`
  }
  return lastTwo
}

function sharesRegistrableDomain(targetHostname: string, candidateHostname: string): boolean {
  const a = targetHostname.trim().toLowerCase().replace(/\.+$/, '').replace(/^www\./, '')
  const b = candidateHostname.trim().toLowerCase().replace(/\.+$/, '').replace(/^www\./, '')
  if (!a || !b) return false
  if (a === b || b.endsWith(`.${a}`) || a.endsWith(`.${b}`)) return true
  return extractRegistrableDomain(a) === extractRegistrableDomain(b)
}

const WAF_BLOCK_HTTP_STATUSES = new Set([403, 429, 503])

const CHALLENGE_HEADING_RE =
  /\b(?:just a moment|attention required|access denied|verify you are human|bot verification|security check|human verification|checking your browser|one more step|vercel security checkpoint)\b/i

function hasSubstantialNormalPageContent(html: string): boolean {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (stripped.length >= 600 && !CHALLENGE_HEADING_RE.test(stripped.slice(0, 120))) {
    return true
  }
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)
  const h1Text = h1Match ? h1Match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''
  if (h1Text && !CHALLENGE_HEADING_RE.test(h1Text) && (stripped.length >= 160 || /<(?:main|article|nav|footer)\b/i.test(html))) {
    return true
  }
  return false
}

export function detectWafChallenge(
  status: number,
  headers: Headers,
  title: string | null,
  html: string,
): WafDetectionResult {
  const isWafStatus = WAF_BLOCK_HTTP_STATUSES.has(status)
  const isHttpOk = status >= 200 && status < 400
  const server = (headers.get('server') ?? '').toLowerCase()
  const cfMitigated = (headers.get('cf-mitigated') ?? '').toLowerCase()
  const cfRay = headers.get('cf-ray')
  const vercelMitigated = (headers.get('x-vercel-mitigated') ?? '').toLowerCase()
  const vercelId = headers.get('x-vercel-id')
  const vercelChallenge = headers.get('x-vercel-challenge-token')
  const amznWafAction = (headers.get('x-amzn-waf-action') ?? '').toLowerCase()
  const amzCfId = headers.get('x-amz-cf-id')
  const datadomeHeader = (headers.get('x-datadome') ?? '').trim()
  const akamaiHeader = headers.get('x-akamai-transformed')
  const titleTrimmed = (title ?? '').trim()

  const inferProviderFromHeaders = (): string | null => {
    if (server.includes('cloudflare') || cfRay) return 'cloudflare'
    if (server.includes('vercel') || vercelId || vercelChallenge) return 'vercel'
    if (amzCfId || server.includes('cloudfront') || server.includes('awselb')) return 'aws-waf'
    if (datadomeHeader) return 'datadome'
    if (akamaiHeader || server.includes('akamai')) return 'akamai'
    return null
  }

  // On HTTP 200, only allow HTML-body-only heuristics for short challenge shells (< 15KB)
  // that lack normal semantic page content, preventing false positives on healthy sites that
  // embed passive bot-detection scripts (CF jsd, Turnstile, AWS WAF JS SDK, x-datadome: protected).
  const allowBodyOnlyChallengeMatch = !isHttpOk || (html.length < 15_000 && !hasSubstantialNormalPageContent(html))

  // 1. Explicit challenge headers & challenge page titles (authoritative even on HTTP 200)
  if (
    cfMitigated === 'challenge' ||
    /^(?:just a moment\.{0,3}|attention required!?\s*\|\s*cloudflare|checking your browser)$/i.test(titleTrimmed)
  ) {
    return {
      blocked: true,
      provider: 'cloudflare',
      reason: `HTTP ${status} (Cloudflare challenge${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
    }
  }

  if (
    vercelMitigated === 'challenge' ||
    Boolean(vercelChallenge) ||
    /vercel security checkpoint/i.test(titleTrimmed)
  ) {
    return {
      blocked: true,
      provider: 'vercel',
      reason: `HTTP ${status} (Vercel Security Checkpoint${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
    }
  }

  if (amznWafAction === 'challenge' || amznWafAction === 'captcha') {
    return {
      blocked: true,
      provider: 'aws-waf',
      reason: `HTTP ${status} (AWS WAF challenge)`,
    }
  }

  if (/ddos-guard/i.test(titleTrimmed)) {
    return {
      blocked: true,
      provider: 'ddos-guard',
      reason: `HTTP ${status} (DDoS-Guard challenge)`,
    }
  }

  if (
    /^(?:access denied|attention required!?|verify you are human|bot verification|security check|human verification)$/i.test(
      titleTrimmed,
    )
  ) {
    const provider = inferProviderFromHeaders() ?? 'unknown'
    return {
      blocked: true,
      provider,
      reason: `HTTP ${status} (Bot challenge${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
    }
  }

  // 2. HTML body challenge signatures (strict on 403/429/503; gated to short challenge shells on HTTP 200)
  if (allowBodyOnlyChallengeMatch) {
    // Note: on HTTP 200, never treat Cloudflare's passive /cdn-cgi/challenge-platform/.../scripts/jsd/
    // background detection script as a WAF block.
    const hasCfBodyChallenge = isHttpOk
      ? /cf-browser-verification|_cf_chl_opt|cf-challenge-running|__cf_chl_tk|id=["']challenge-form["']/i.test(html)
      : /\/cdn-cgi\/challenge-platform|cf-browser-verification|_cf_chl_opt|cf-challenge-running|__cf_chl_tk/i.test(html)
    if (hasCfBodyChallenge) {
      return {
        blocked: true,
        provider: 'cloudflare',
        reason: `HTTP ${status} (Cloudflare challenge${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
      }
    }

    if (/vercel security checkpoint|__vercel_challenge|_vcrcs/i.test(html)) {
      return {
        blocked: true,
        provider: 'vercel',
        reason: `HTTP ${status} (Vercel Security Checkpoint${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
      }
    }

    const hasAwsWafBodyChallenge = isHttpOk
      ? /aws-waf-captcha/i.test(html)
      : /awswaf|aws-waf-captcha/i.test(html)
    if (hasAwsWafBodyChallenge) {
      return {
        blocked: true,
        provider: 'aws-waf',
        reason: `HTTP ${status} (AWS WAF challenge)`,
      }
    }

    const hasDatadomeBlock =
      (!isHttpOk && Boolean(datadomeHeader)) ||
      /geo\.captcha-delivery\.com|datadome\.co\/captcha/i.test(html)
    if (hasDatadomeBlock) {
      return {
        blocked: true,
        provider: 'datadome',
        reason: `HTTP ${status} (DataDome bot challenge)`,
      }
    }

    if (/_incapsula_resource|incapsula incident id/i.test(html)) {
      return {
        blocked: true,
        provider: 'imperva',
        reason: `HTTP ${status} (Imperva/Incapsula challenge)`,
      }
    }

    const hasPxChallenge = isHttpOk
      ? /px-captcha|access to this page has been denied/i.test(html)
      : /_pxhd|px-captcha|access to this page has been denied/i.test(html)
    if (hasPxChallenge) {
      return {
        blocked: true,
        provider: 'perimeterx',
        reason: `HTTP ${status} (PerimeterX/HUMAN challenge)`,
      }
    }

    if (/check\.ddos-guard\.net/i.test(html)) {
      return {
        blocked: true,
        provider: 'ddos-guard',
        reason: `HTTP ${status} (DDoS-Guard challenge)`,
      }
    }

    if (/sucuri website firewall|access denied - sucuri/i.test(html)) {
      return {
        blocked: true,
        provider: 'sucuri',
        reason: `HTTP ${status} (Sucuri WAF block)`,
      }
    }

    if (/access denied.*edgesuite|reference #[0-9a-f.]+.*akamai/i.test(html)) {
      return {
        blocked: true,
        provider: 'akamai',
        reason: `HTTP ${status} (Akamai WAF block)`,
      }
    }

    if (
      /verify you are human|checking if the site connection is secure|enable javascript and cookies to continue|we'?re verifying your browser/i.test(
        html,
      )
    ) {
      const provider = inferProviderFromHeaders() ?? 'unknown'
      return {
        blocked: true,
        provider,
        reason: `HTTP ${status} (Bot challenge${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
      }
    }
  }

  // 3. HTTP 403 / 429 / 503 status fallback
  if (isWafStatus) {
    const provider = inferProviderFromHeaders() ?? 'unknown'
    return {
      blocked: true,
      provider,
      reason: `HTTP ${status} (${provider !== 'unknown' ? `${provider} ` : ''}WAF/rate-limit block${titleTrimmed ? `: "${titleTrimmed}"` : ''})`,
    }
  }

  return { blocked: false, provider: null, reason: null }
}

const PAID_MONETIZATION_SIGNAL_RE =
  /\b(?:stripe|paddle|lemonsqueezy|polar|gumroad|chargebee|recurly|fastspring|braintree|saas subscription|payg \/ credits|paid saas|enterprise)\b/i

const AD_MONETIZATION_SIGNAL_RE = /\b(?:adsense|mediavine|ezoic|raptive|adthrive)\b/i

function hasPositiveDetectedPrice(prices: readonly string[] | undefined): boolean {
  if (!prices || prices.length === 0) return false
  return prices.some((p) => {
    const match = p.match(/\d+(?:,\d{3})*(?:\.\d{1,2})?/)
    if (!match) return false
    const val = Number(match[0].replace(/,/g, ''))
    return Number.isFinite(val) && val > 0
  })
}

const FREE_ONLINE_UTILITY_CUE_RE =
  /\bfree\b[\w\s-]{0,40}\b(?:online|tool|tools|calculator|calculators|generator|generators|converter|converters|validator|validators|checker|checkers|maker|builder|formatter|editor|viewer|compressor|merger|splitter|solver|utility|utilities|forever)\b|\b(?:online|tool|calculator|generator|converter|validator|checker|maker|formatter|editor|compressor|solver)\b[\w\s-]{0,30}\b(?:for\s+free|free\s+online|100%\s+free|free\s+forever)\b/i

export function classifyCompetitorMonetizationTier(
  report: Pick<
    CompetitorSpyReport,
    'blocked_by_waf' | 'unverified' | 'monetization' | 'pricing_signals' | 'ads_txt_entries' | 'seo_geo'
  > &
    Partial<Pick<CompetitorSpyReport, 'url' | 'origin' | 'http_status' | 'title' | 'h1'>>,
): CompetitorMonetizationClassification {
  if (report.blocked_by_waf || report.unverified || !report.seo_geo) {
    return { monetization_tier: 'unknown', free_utility_threat: false }
  }
  if (typeof report.http_status === 'number' && report.http_status >= 400) {
    return { monetization_tier: 'unknown', free_utility_threat: false }
  }

  const targetHost = normalizeHostname(report.url ?? report.origin ?? '')
  const isKnownFreeIncumbent = targetHost ? isFreeIncumbentKillerDomain(targetHost) : false

  const ps = report.pricing_signals
  const hasPaidSaas =
    (ps?.billing_providers?.length ?? 0) > 0 ||
    Boolean(ps?.has_subscription || ps?.has_payg_credits || ps?.has_enterprise) ||
    hasPositiveDetectedPrice(ps?.detected_prices) ||
    report.monetization.some((m) => PAID_MONETIZATION_SIGNAL_RE.test(m))

  if (hasPaidSaas) {
    // Free-utility incumbents (e.g., smallpdf.com, ilovepdf.com, canva.com, omnicalculator.com)
    // still represent a free substitution threat even when they also offer Pro/Enterprise tiers.
    return { monetization_tier: 'paid_saas', free_utility_threat: isKnownFreeIncumbent }
  }

  const hasAds =
    (report.ads_txt_entries ?? 0) > 0 ||
    report.monetization.some((m) => AD_MONETIZATION_SIGNAL_RE.test(m))

  if (hasAds) {
    return { monetization_tier: 'ad_only', free_utility_threat: true }
  }

  if (report.seo_geo.has_pricing_link) {
    if (ps?.pricing_page_fetched && ps.has_free_tier) {
      return { monetization_tier: 'free_lead_magnet', free_utility_threat: true }
    }
    return { monetization_tier: 'unknown', free_utility_threat: isKnownFreeIncumbent }
  }

  const headingText = `${report.title ?? ''} ${report.h1 ?? ''}`.trim()
  const hasExplicitFreeUtilitySignal = Boolean(
    isKnownFreeIncumbent ||
      ps?.has_free_tier ||
      (headingText && FREE_ONLINE_UTILITY_CUE_RE.test(headingText)),
  )

  if (hasExplicitFreeUtilitySignal) {
    return { monetization_tier: 'free_lead_magnet', free_utility_threat: true }
  }

  return { monetization_tier: 'unknown', free_utility_threat: false }
}

const NON_HTML_PRICING_EXT_RE = /\.(?:md|txt|pdf|json|xml|css|js|mjs|cjs|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|zip)$/i
const NON_PRICING_SECTION_PATH_RE =
  /^\/(?:blog|news|docs|documentation|help|support|changelog|guides?|articles?|press|wiki)(?:\/|$)/i
const PRICING_HREF_PATH_RE =
  /(?:^|\/)(?:pricing|plans?|pro|upgrade|billing)(?:[-_/?#]|$)|(?:^|\/)[^/]*(?:pricing|plans)[^/]*(?:\/|$)/i

function stripUtf8Bom(text: string): string {
  return text.replace(/^\uFEFF/, '')
}

function isHtmlOrJsonPayload(body: string, contentType: string | null): boolean {
  const ct = (contentType ?? '').toLowerCase()
  if (ct.includes('text/html') || ct.includes('application/xhtml') || ct.includes('application/json')) {
    return true
  }
  const clean = stripUtf8Bom(body).trimStart()
  if (!clean) return false
  return clean.startsWith('<!') || clean.startsWith('<') || clean.startsWith('{') || clean.startsWith('[')
}

function cancelResponseBody(res: Response | undefined | null): void {
  try {
    res?.body?.cancel().catch(() => {})
  } catch {
    // ignore already-locked or disturbed body
  }
}

function detectHtmlMonetizationProviders(html: string): {
  adProviders: string[]
  billingProviders: string[]
} {
  const adProviders: string[] = []
  const billingProviders: string[] = []

  // Collect URLs from script/iframe/link/form/ins resource attributes and inline script bodies,
  // avoiding false positives from plain prose mentioning "paddle.com" or "polar.sh" in comparisons.
  const resourceUrls: string[] = []
  const tagAttrRe =
    /<(?:script|iframe|link|form|ins)\b[^>]*\b(?:src|href|action|data-ad-client)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
  let m: RegExpExecArray | null
  while ((m = tagAttrRe.exec(html)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (val) resourceUrls.push(val)
  }

  const anchorHrefRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
  const anchorUrls: string[] = []
  while ((m = anchorHrefRe.exec(html)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (val) anchorUrls.push(val)
  }

  const inlineScripts: string[] = []
  const inlineScriptRe = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi
  while ((m = inlineScriptRe.exec(html)) !== null) {
    if (m[1]) inlineScripts.push(m[1])
  }

  const resJoined = resourceUrls.join('\n')
  const anchorJoined = anchorUrls.join('\n')
  const scriptJoined = inlineScripts.join('\n')
  const resAndScript = `${resJoined}\n${scriptJoined}`

  if (/googlesyndication\.com|ca-pub-\d+/i.test(resAndScript)) adProviders.push('Google AdSense')
  if (/mediavine\.com/i.test(resJoined)) adProviders.push('Mediavine')
  if (/ezoic\.net|ezojs\.com/i.test(resJoined)) adProviders.push('Ezoic')
  if (/adthrive\.com|cafemedia\.com/i.test(resJoined)) adProviders.push('Raptive/AdThrive')

  if (
    /cdn\.paddle\.com|paddle\.js|(?:checkout|pay|buy)\.paddle\.com/i.test(resJoined) ||
    /(?:checkout|pay|buy)\.paddle\.com/i.test(anchorJoined) ||
    /\bPaddle\.(?:Setup|Initialize|Checkout)\b/.test(scriptJoined)
  ) {
    billingProviders.push('Paddle')
  }
  if (
    /js\.stripe\.com|checkout\.stripe\.com|billing\.stripe\.com|buy\.stripe\.com/i.test(resJoined) ||
    /(?:checkout|billing|buy)\.stripe\.com/i.test(anchorJoined) ||
    /\bStripe\s*\(\s*['"]pk_(?:live|test)_/.test(scriptJoined)
  ) {
    billingProviders.push('Stripe')
  }
  if (
    /assets\.lemonsqueezy\.com|lemon\.js|lemonsqueezy\.com\/(?:checkout|buy)/i.test(resJoined) ||
    /lemonsqueezy\.com\/(?:checkout|buy)/i.test(anchorJoined) ||
    /\b(?:createLemonSqueezy|LemonSqueezy\.Setup)\b/.test(scriptJoined)
  ) {
    billingProviders.push('LemonSqueezy')
  }
  if (
    /(?:buy|checkout|api)\.polar\.sh|polar\.sh\/(?:checkout|c\/)/i.test(resJoined) ||
    /(?:buy|checkout)\.polar\.sh|polar\.sh\/(?:checkout|c\/)/i.test(anchorJoined) ||
    /\bPolarEmbedCheckout\b/.test(scriptJoined)
  ) {
    billingProviders.push('Polar')
  }
  if (
    /gumroad\.com\/(?:js\/gumroad|l\/)/i.test(resJoined) ||
    /gumroad\.com\/l\//i.test(anchorJoined)
  ) {
    billingProviders.push('Gumroad')
  }
  if (
    /js\.chargebee\.com|chargebee\.com\/(?:hosted_pages|v2)/i.test(resJoined) ||
    /chargebee\.com\/hosted_pages/i.test(anchorJoined) ||
    /\bChargebee\.init\b/.test(scriptJoined)
  ) {
    billingProviders.push('Chargebee')
  }
  if (
    /js\.recurly\.com|recurly\.js/i.test(resJoined) ||
    /\brecurly\.configure\b/.test(scriptJoined)
  ) {
    billingProviders.push('Recurly')
  }
  if (
    /onfastspring\.com|fastspring\.com\/(?:sbl|builder)/i.test(resJoined) ||
    /onfastspring\.com/i.test(anchorJoined)
  ) {
    billingProviders.push('FastSpring')
  }
  if (/braintreegateway\.com|braintreepayments\.com/i.test(resJoined)) {
    billingProviders.push('Braintree')
  }

  return { adProviders, billingProviders }
}

function scorePricingPathname(pathname: string): number {
  const clean = pathname.toLowerCase().replace(/\/+$/, '') || '/'
  if (clean === '/pricing') return 100
  if (clean === '/plans') return 90
  if (/(?:^|\/)pricing(?:\/|$)/.test(clean)) return 80
  if (/pricing/.test(clean)) return 70
  if (/(?:^|\/)plans?(?:\/|$)/.test(clean)) return 60
  if (/plans/.test(clean)) return 50
  if (/(?:^|\/)(?:pro|upgrade|billing)(?:\/|$)/.test(clean)) return 40
  return 10
}

function extractSameOriginPricingUrl(html: string, baseUrl: URL): string | null {
  const anchorRegex = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
  let bestUrl: string | null = null
  let bestScore = -1
  let match: RegExpExecArray | null
  while ((match = anchorRegex.exec(html)) !== null) {
    const rawHref = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (!rawHref || rawHref.startsWith('#') || /^(?:mailto:|javascript:|tel:|data:)/i.test(rawHref)) {
      continue
    }
    try {
      const candidate = new URL(rawHref, baseUrl)
      candidate.hash = ''
      if (candidate.origin !== baseUrl.origin) continue
      if (NON_HTML_PRICING_EXT_RE.test(candidate.pathname)) continue
      if (NON_PRICING_SECTION_PATH_RE.test(candidate.pathname)) continue
      if (!PRICING_HREF_PATH_RE.test(candidate.pathname)) continue
      if (candidate.pathname === baseUrl.pathname && candidate.search === baseUrl.search) continue
      const safe = assertSafePublicHttpUrl(candidate.toString())
      const score = scorePricingPathname(safe.pathname)
      if (score > bestScore) {
        bestScore = score
        bestUrl = safe.toString()
      }
    } catch {
      // ignore unsafe or malformed href
    }
  }
  return bestUrl
}

function detectHasPricingLink(html: string, sameOriginPricingUrl: string | null): boolean {
  if (sameOriginPricingUrl) return true
  const anchorRegex = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
  let match: RegExpExecArray | null
  while ((match = anchorRegex.exec(html)) !== null) {
    const rawHref = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (!rawHref || rawHref.startsWith('#') || /^(?:mailto:|javascript:|tel:|data:)/i.test(rawHref)) {
      continue
    }
    if (NON_HTML_PRICING_EXT_RE.test(rawHref)) continue
    if (/(?:^|\/)(?:blog|news|docs|documentation|help|support|changelog|guides?|articles?|press|wiki)\//i.test(rawHref)) {
      continue
    }
    if (/(?:^|\/)[^/?#]*(?:pricing|plans)(?:[^/?#]*)(?:$|[/?#])/i.test(rawHref)) {
      return true
    }
  }
  return false
}

function buildPricingModels(opts: {
  detectedPrices: readonly string[]
  hasFreeTier: boolean
  hasSubscription: boolean
  hasPaygCredits: boolean
  hasEnterprise: boolean
  billingProviders: readonly string[]
}): string[] {
  const models: string[] = []
  const hasPositivePrice = hasPositiveDetectedPrice(opts.detectedPrices)
  const hasPaidEvidence =
    hasPositivePrice ||
    opts.hasSubscription ||
    opts.hasPaygCredits ||
    opts.hasEnterprise ||
    opts.billingProviders.length > 0

  if (opts.hasSubscription) models.push('SaaS Subscription')
  if (opts.hasPaygCredits) models.push('PAYG / Credits')
  if (opts.hasFreeTier && hasPaidEvidence) models.push('Freemium')
  if (opts.hasEnterprise) models.push('Enterprise')
  if (models.length === 0 && hasPositivePrice) models.push('Paid SaaS')
  return models
}

const HOMEPAGE_PRICE_BILLING_CYCLE_RE =
  /(?:\/\s*(?:mo(?:nth)?|yr|year|seat|user)\b|per\s+(?:month|year|seat|user)\b|billed\s+(?:monthly|annually|yearly)\b)/i
const HOMEPAGE_PRICE_PLAN_CONTEXT_RE =
  /\b(?:pro|starter|team|teams|business|enterprise|growth|plus|premium|plan|tier|subscription|license|pack|credits?)\b/i
const NON_SAAS_AMOUNT_CONTEXT_RE =
  /\b(?:save|saving|saved|savings|funding|raised|valuation|series\s+[a-z]|mortgage|loan|salary|revenue|worth|grant|prize|fine|penalty|example)\b/i

function extractPricingPageSignals(
  html: string,
  billingProviders: readonly string[],
  opts?: { isPricingPage?: boolean },
): Omit<CompetitorPricingSignals, 'pricing_url' | 'pricing_page_fetched' | 'pricing_http_status' | 'billing_providers'> {
  const isPricingPage = opts?.isPricingPage ?? true
  const visibleText = decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' '),
  ).trim()

  const priceRe =
    /(?:\$|€|£)\s*\d+(?:,\d{3})*(?:\.\d{1,2})?(?!(?:\s*(?:million|billion|thousand|trillion)\b|[MBKmbk]\b))(?:\s*\/\s*(?:mo(?:nth)?|yr|year|seat|user|credit|k)\b)?/gi

  const rawPrices: string[] = []
  for (const m of visibleText.matchAll(priceRe)) {
    const raw = m[0]
    const idx = m.index ?? 0
    if (!isPricingPage) {
      const ctxStart = Math.max(0, idx - 48)
      const ctxEnd = Math.min(visibleText.length, idx + raw.length + 48)
      const ctx = visibleText.slice(ctxStart, ctxEnd)
      const hasCycle = HOMEPAGE_PRICE_BILLING_CYCLE_RE.test(ctx)
      const hasPlanWord = HOMEPAGE_PRICE_PLAN_CONTEXT_RE.test(ctx)
      if (!hasCycle && !hasPlanWord) continue
      if (!hasCycle && NON_SAAS_AMOUNT_CONTEXT_RE.test(ctx)) continue
    }
    rawPrices.push(raw)
  }

  const detectedPrices = Array.from(
    new Set(
      rawPrices.map((p) =>
        p
          .replace(/\s+/g, '')
          .replace(/\/month$/i, '/mo')
          .replace(/\/year$/i, '/yr'),
      ),
    ),
  ).slice(0, 12)

  const hasFreeTier =
    /\bfree\s+(?:plan|tier|trial|account|forever|credits?|starter)\b|\bstart\s+for\s+free\b|(?:\$|€|£)\s*0+(?:\.0+)?(?:\s*\/|\b)/i.test(
      visibleText,
    )
  const textWithoutZeroPrices = visibleText.replace(
    /(?:\$|€|£)\s*0+(?:\.0+)?(?:\s*(?:\/\s*(?:mo(?:nth)?|yr|year|seat|user|credit|k)|per\s+(?:month|year|seat|user)))?\b/gi,
    ' ',
  )
  const hasSubscription =
    /(?:(?:\$|€|£)\s*(?:[1-9]\d*(?:,\d{3})*(?:\.\d{1,2})?|0\.(?:[1-9]\d?|\d[1-9]))(?!(?:\s*(?:million|billion|thousand|trillion)\b|[MBKmbk]\b))\s*(?:\/\s*(?:mo(?:nth)?|yr|year)|per\s+(?:month|year))\b)|\b(?:billed\s+(?:monthly|annually|yearly)|monthly\s+(?:plan|billing|subscription)|annual\s+(?:plan|billing|subscription)|recurring\s+subscription)\b/i.test(
      textWithoutZeroPrices,
    )
  const textWithoutFreeCredits = visibleText
    .replace(/\b\d[\d,]*\s+free\s+credits?\b/gi, ' ')
    .replace(/\bfree\s+\d[\d,]*\s+credits?\b/gi, ' ')
    .replace(/\b\d[\d,]*\s+credits?\s+(?:for\s+)?free\b/gi, ' ')
    .replace(/\bfree\s+(?:bonus\s+|starter\s+|trial\s+)?credits?\b/gi, ' ')
  const hasPaygCredits =
    /\b(?:pay[\s-]+as[\s-]+you[\s-]+go|payg|credit\s+pack|buy\s+credits?|one[\s-]+time\s+(?:payment|purchase|pack)|prepaid\s+credits?|\d[\d,]*\s+credits?\b)\b/i.test(
      textWithoutFreeCredits,
    )
  const hasEnterprise =
    /\b(?:enterprise\s+(?:plan|tier|pricing)|custom\s+pricing|contact\s+sales|talk\s+to\s+sales)\b/i.test(
      visibleText,
    )

  const models = buildPricingModels({
    detectedPrices,
    hasFreeTier,
    hasSubscription,
    hasPaygCredits,
    hasEnterprise,
    billingProviders,
  })

  return {
    models,
    has_free_tier: hasFreeTier,
    has_subscription: hasSubscription,
    has_payg_credits: hasPaygCredits,
    has_enterprise: hasEnterprise,
    detected_prices: detectedPrices,
  }
}

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '')
}

function isValidSitemapXml(body: string): boolean {
  const trimmed = stripXmlComments(stripUtf8Bom(body)).trim()
  if (
    !trimmed ||
    /^<!doctype\s+html/i.test(trimmed) ||
    /^<html\b/i.test(trimmed) ||
    trimmed.startsWith('{')
  ) {
    return false
  }
  return /<(?:[a-z0-9_-]+:)?(?:urlset|sitemapindex|loc)\b/i.test(trimmed)
}

const ADS_TXT_RECORD_RE =
  /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}\s*,\s*[^,\s#]+\s*,\s*(?:DIRECT|RESELLER)(?:\s*,\s*[^,\s#]+)?$/i

export async function runCompetitorSpy(
  targetUrl: string,
  opts?: { fetchImpl?: FetchLike },
): Promise<CompetitorSpyReport> {
  const fetchImpl = opts?.fetchImpl ?? fetch
  const normalized = /^https?:\/\//i.test(targetUrl) ? targetUrl : `https://${targetUrl}`
  const parsed = assertSafePublicHttpUrl(normalized)
  const origin = parsed.origin
  const defaultSitemapUrl = `${origin}/sitemap.xml`

  const [homeRes, adsRes, robotsRes, llmsRes, sitemapRes] = await Promise.allSettled([
    fetchSafePublicUrl(parsed.toString(), {}, DEFAULT_TIMEOUT_MS, fetchImpl),
    fetchSafePublicUrl(`${origin}/ads.txt`, {}, 5000, fetchImpl),
    fetchSafePublicUrl(`${origin}/robots.txt`, {}, 5000, fetchImpl),
    fetchSafePublicUrl(`${origin}/llms.txt`, {}, 5000, fetchImpl),
    fetchSafePublicUrl(defaultSitemapUrl, {}, 5000, fetchImpl),
  ])

  const cancelAuxBodies = () => {
    for (const settled of [adsRes, robotsRes, llmsRes, sitemapRes]) {
      if (settled.status === 'fulfilled') cancelResponseBody(settled.value)
    }
  }

  if (homeRes.status === 'rejected') {
    cancelAuxBodies()
    if (homeRes.reason instanceof CliExecutionError) {
      throw homeRes.reason
    }
    throw new CliExecutionError({
      code: 'DISCOVER_SPY_FETCH_FAILED',
      category: 'network',
      reason: `Failed to fetch ${normalized}: ${homeRes.reason instanceof Error ? homeRes.reason.message : String(homeRes.reason)}`,
      exitCode: EXIT_CODES.TIMEOUT,
      retryable: true,
    })
  }

  const res = homeRes.value
  let effectiveBaseUrl = parsed
  if (typeof res.url === 'string' && res.url.trim()) {
    try {
      effectiveBaseUrl = assertSafePublicHttpUrl(res.url)
    } catch {
      // keep initial parsed URL if response URL is empty or invalid
    }
  }
  const effectiveOrigin = effectiveBaseUrl.origin

  const html = await res.text()
  const headers = res.headers

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : null

  const waf = detectWafChallenge(res.status, headers, title, html)
  if (waf.blocked) {
    cancelAuxBodies()
    const blockedTech = new Set<string>()
    const serverHeader = (headers.get('server') ?? '').toLowerCase()
    if (serverHeader.includes('cloudflare') || headers.get('cf-ray') || waf.provider === 'cloudflare') {
      blockedTech.add('Cloudflare')
    }
    if (headers.get('x-vercel-id') || serverHeader.includes('vercel') || waf.provider === 'vercel') {
      blockedTech.add('Vercel')
    }
    return {
      url: normalized,
      origin: effectiveOrigin,
      http_status: res.status,
      blocked_by_waf: true,
      waf_provider: waf.provider,
      waf_reason: waf.reason,
      unverified: true,
      title,
      title_length: title?.length ?? 0,
      h1: null,
      monetization: [],
      monetization_tier: 'unknown',
      free_utility_threat: false,
      pricing_signals: null,
      ads_txt_entries: 0,
      tech_stack: Array.from(blockedTech),
      seo_geo: null,
    }
  }

  // Non-WAF HTTP 4xx/5xx error responses (404, 500, 502, 504, 401, 406, 451, etc.)
  // must be marked unverified instead of treating error page HTML as competitor signals.
  if (res.status >= 400) {
    cancelAuxBodies()
    return {
      url: normalized,
      origin: effectiveOrigin,
      http_status: res.status,
      blocked_by_waf: false,
      waf_provider: null,
      waf_reason: null,
      unverified: true,
      title: null,
      title_length: 0,
      h1: null,
      monetization: [],
      monetization_tier: 'unknown',
      free_utility_threat: false,
      pricing_signals: null,
      ads_txt_entries: 0,
      tech_stack: [],
      seo_geo: null,
    }
  }

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)
  const h1 = h1Match ? decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) : null

  const monetization = new Set<string>()
  const billingProviders = new Set<string>()
  const htmlLow = html.toLowerCase()
  const homeProviders = detectHtmlMonetizationProviders(html)
  for (const p of homeProviders.adProviders) monetization.add(p)
  for (const p of homeProviders.billingProviders) {
    monetization.add(p)
    billingProviders.add(p)
  }

  const matchedPricingUrl = extractSameOriginPricingUrl(html, effectiveBaseUrl)
  const hasPricingLink = detectHasPricingLink(html, matchedPricingUrl)
  const isTargetPricingPage = /\/(?:pricing|plans)(?:\/|$)/i.test(effectiveBaseUrl.pathname)

  const homeExtracted = extractPricingPageSignals(html, Array.from(billingProviders), {
    isPricingPage: isTargetPricingPage,
  })

  let pricingSignals: CompetitorPricingSignals = {
    pricing_url: isTargetPricingPage ? effectiveBaseUrl.toString() : null,
    pricing_page_fetched: false,
    pricing_http_status: null,
    billing_providers: Array.from(billingProviders),
    models: [],
    has_free_tier: false,
    has_subscription: false,
    has_payg_credits: false,
    has_enterprise: false,
    detected_prices: [],
  }

  if (isTargetPricingPage) {
    for (const m of homeExtracted.models) monetization.add(m)
    pricingSignals = {
      pricing_url: effectiveBaseUrl.toString(),
      pricing_page_fetched: true,
      pricing_http_status: res.status,
      billing_providers: Array.from(billingProviders),
      ...homeExtracted,
    }
  } else if (hasPricingLink) {
    const fallbackPricingUrl = `${effectiveOrigin}/pricing`
    const pricingCandidates: string[] = []
    if (matchedPricingUrl) pricingCandidates.push(matchedPricingUrl)
    if (!pricingCandidates.includes(fallbackPricingUrl)) pricingCandidates.push(fallbackPricingUrl)

    for (const candidateUrl of pricingCandidates) {
      try {
        const safePricingUrl = assertSafePublicHttpUrl(candidateUrl)
        if (safePricingUrl.origin !== effectiveOrigin) continue
        const pricingRes = await fetchSafePublicUrl(safePricingUrl.toString(), {}, 5000, fetchImpl)
        pricingSignals.pricing_url = safePricingUrl.toString()
        pricingSignals.pricing_http_status = pricingRes.status
        if (pricingRes.ok && pricingRes.status < 400) {
          const pricingHtml = await pricingRes.text()
          const pTitleMatch = pricingHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
          const pTitle = pTitleMatch
            ? decodeHtmlEntities(pTitleMatch[1].replace(/\s+/g, ' ').trim())
            : null
          const pricingWaf = detectWafChallenge(pricingRes.status, pricingRes.headers, pTitle, pricingHtml)
          if (pricingWaf.blocked) {
            continue
          }
          const pageProviders = detectHtmlMonetizationProviders(pricingHtml)
          for (const p of pageProviders.adProviders) monetization.add(p)
          for (const p of pageProviders.billingProviders) {
            monetization.add(p)
            billingProviders.add(p)
          }
          const pageExtracted = extractPricingPageSignals(pricingHtml, Array.from(billingProviders), {
            isPricingPage: true,
          })
          // Merge pricing-page signals with homepage SSR signals so a CSR-shell /pricing page
          // does not wipe pricing evidence already present on the SSR homepage.
          const mergedDetectedPrices = Array.from(
            new Set([...pageExtracted.detected_prices, ...homeExtracted.detected_prices]),
          ).slice(0, 12)
          const mergedFreeTier = pageExtracted.has_free_tier || homeExtracted.has_free_tier
          const mergedSubscription = pageExtracted.has_subscription || homeExtracted.has_subscription
          const mergedPaygCredits = pageExtracted.has_payg_credits || homeExtracted.has_payg_credits
          const mergedEnterprise = pageExtracted.has_enterprise || homeExtracted.has_enterprise
          const mergedModels = buildPricingModels({
            detectedPrices: mergedDetectedPrices,
            hasFreeTier: mergedFreeTier,
            hasSubscription: mergedSubscription,
            hasPaygCredits: mergedPaygCredits,
            hasEnterprise: mergedEnterprise,
            billingProviders: Array.from(billingProviders),
          })
          for (const m of mergedModels) monetization.add(m)
          pricingSignals = {
            pricing_url: safePricingUrl.toString(),
            pricing_page_fetched: true,
            pricing_http_status: pricingRes.status,
            billing_providers: Array.from(billingProviders),
            models: mergedModels,
            has_free_tier: mergedFreeTier,
            has_subscription: mergedSubscription,
            has_payg_credits: mergedPaygCredits,
            has_enterprise: mergedEnterprise,
            detected_prices: mergedDetectedPrices,
          }
          break
        } else {
          cancelResponseBody(pricingRes)
        }
      } catch {
        // ignore network/timeout errors on optional pricing page fetch
      }
    }
  }

  if (!pricingSignals.pricing_page_fetched) {
    for (const m of homeExtracted.models) monetization.add(m)
    pricingSignals = {
      ...pricingSignals,
      billing_providers: Array.from(billingProviders),
      ...homeExtracted,
    }
  }

  let adsTxtEntries = 0
  if (adsRes.status === 'fulfilled') {
    if (adsRes.value.ok) {
      const adsContentType = adsRes.value.headers.get('content-type')
      if (adsContentType && /(?:text\/html|application\/xhtml|application\/json)/i.test(adsContentType)) {
        cancelResponseBody(adsRes.value)
      } else {
        const adsBody = await adsRes.value.text()
        if (!isHtmlOrJsonPayload(adsBody, adsContentType)) {
          const validLines = stripUtf8Bom(adsBody)
            .split(/\r?\n/)
            .map((l) => l.replace(/#.*$/, '').trim())
            .filter((l) => l.length > 0 && ADS_TXT_RECORD_RE.test(l))
          adsTxtEntries = validLines.length
          if (adsTxtEntries > 0) {
            if (validLines.some((l) => /^google\.com\s*,\s*pub-/i.test(l))) {
              monetization.add('Google AdSense (ads.txt)')
            }
            if (validLines.some((l) => /mediavine/i.test(l))) {
              monetization.add('Mediavine (ads.txt)')
            }
            if (validLines.some((l) => /ezoic/i.test(l))) {
              monetization.add('Ezoic (ads.txt)')
            }
          }
        }
      }
    } else {
      cancelResponseBody(adsRes.value)
    }
  }

  const tech = new Set<string>()
  const serverHeader = (headers.get('server') ?? '').toLowerCase()
  const poweredBy = (headers.get('x-powered-by') ?? '').toLowerCase()
  if (serverHeader.includes('cloudflare') || headers.get('cf-ray')) tech.add('Cloudflare')
  if (headers.get('x-vercel-id') || serverHeader.includes('vercel')) tech.add('Vercel')
  if (htmlLow.includes('astro-island') || /generator"[^>]*content="astro/i.test(html)) tech.add('Astro')
  if (htmlLow.includes('__next_data__') || htmlLow.includes('/_next/static') || poweredBy.includes('next.js')) tech.add('Next.js')
  if (htmlLow.includes('__nuxt')) tech.add('Nuxt')
  if (htmlLow.includes('wp-content/') || htmlLow.includes('wp-includes/')) tech.add('WordPress')
  if (htmlLow.includes('cdn.shopify.com')) tech.add('Shopify')
  if (htmlLow.includes('webflow.com') || htmlLow.includes('data-wf-site')) tech.add('Webflow')

  const jsonldTypes = new Set<string>()
  const ldRegex = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi
  let m: RegExpExecArray | null
  while ((m = ldRegex.exec(html)) !== null) {
    try {
      const parsedLd = JSON.parse(m[1]) as unknown
      const visited = new WeakSet<object>()
      const collect = (node: unknown) => {
        if (!node || typeof node !== 'object') return
        if (visited.has(node)) return
        visited.add(node)
        if (Array.isArray(node)) {
          node.forEach(collect)
          return
        }
        const rec = node as Record<string, unknown>
        if (typeof rec['@type'] === 'string') jsonldTypes.add(rec['@type'])
        else if (Array.isArray(rec['@type'])) rec['@type'].forEach((t) => jsonldTypes.add(String(t)))
        if (rec['@graph']) collect(rec['@graph'])
        if (rec['mainEntity']) collect(rec['mainEntity'])
        if (rec['offers']) collect(rec['offers'])
        if (rec['itemListElement']) collect(rec['itemListElement'])
        if (rec['item']) collect(rec['item'])
      }
      collect(parsedLd)
    } catch {
      // ignore malformed competitor JSON-LD
    }
  }

  let hasRobots = false
  let hasSitemapInRobots = false
  const declaredRobotsSitemapUrls: string[] = []
  if (robotsRes.status === 'fulfilled') {
    if (robotsRes.value.ok) {
      const robotsContentType = robotsRes.value.headers.get('content-type')
      if (robotsContentType && /(?:text\/html|application\/xhtml|application\/json)/i.test(robotsContentType)) {
        cancelResponseBody(robotsRes.value)
      } else {
        const robotsText = stripUtf8Bom(await robotsRes.value.text())
        if (!isHtmlOrJsonPayload(robotsText, robotsContentType) && robotsText.trim().length > 0) {
          hasRobots = true
          hasSitemapInRobots = /^\s*sitemap:/im.test(robotsText)
          for (const sm of robotsText.matchAll(/^\s*sitemap:\s*(https?:\/\/\S+)/gim)) {
            const candidate = sm[1]?.trim()
            if (candidate && !declaredRobotsSitemapUrls.includes(candidate)) {
              declaredRobotsSitemapUrls.push(candidate)
            }
          }
        }
      }
    } else {
      cancelResponseBody(robotsRes.value)
    }
  }

  let hasSitemapXml = false
  let sitemapUrlCount = 0
  let isSitemapIndex = false
  let sitemapXmlBody: string | null = null

  if (sitemapRes.status === 'fulfilled') {
    if (sitemapRes.value.ok) {
      const candidateXml = await sitemapRes.value.text()
      if (isValidSitemapXml(candidateXml)) {
        sitemapXmlBody = candidateXml
      }
    } else {
      cancelResponseBody(sitemapRes.value)
    }
  }
  if (!sitemapXmlBody && declaredRobotsSitemapUrls.length > 0) {
    for (const declaredUrl of declaredRobotsSitemapUrls.slice(0, 5)) {
      if (declaredUrl === defaultSitemapUrl) continue
      try {
        const safeSitemapUrl = assertSafePublicHttpUrl(declaredUrl)
        if (
          !sharesRegistrableDomain(effectiveBaseUrl.hostname, safeSitemapUrl.hostname) &&
          !sharesRegistrableDomain(parsed.hostname, safeSitemapUrl.hostname)
        ) {
          continue
        }
        const altRes = await fetchSafePublicUrl(safeSitemapUrl.toString(), {}, 5000, fetchImpl)
        if (altRes.ok) {
          const altXml = await altRes.text()
          if (isValidSitemapXml(altXml)) {
            sitemapXmlBody = altXml
            break
          }
        } else {
          cancelResponseBody(altRes)
        }
      } catch {
        // ignore unsafe or failing fallback sitemap
      }
    }
  }
  if (sitemapXmlBody) {
    const cleanedSitemap = stripXmlComments(stripUtf8Bom(sitemapXmlBody))
    hasSitemapXml = true
    sitemapUrlCount = (
      cleanedSitemap.match(/<(?:[a-z0-9_-]+:)?loc\b[^>]*>[\s\S]*?<\/(?:[a-z0-9_-]+:)?loc>/gi) ?? []
    ).length
    isSitemapIndex = /<(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(cleanedSitemap)
  }

  let hasLlms = false
  if (llmsRes.status === 'fulfilled') {
    if (llmsRes.value.ok) {
      const llmsContentType = llmsRes.value.headers.get('content-type')
      if (llmsContentType && /(?:text\/html|application\/xhtml|application\/json)/i.test(llmsContentType)) {
        cancelResponseBody(llmsRes.value)
      } else {
        const llmsText = stripUtf8Bom(await llmsRes.value.text())
        hasLlms = !isHtmlOrJsonPayload(llmsText, llmsContentType) && llmsText.trim().length > 20
      }
    } else {
      cancelResponseBody(llmsRes.value)
    }
  }

  const baseReport = {
    url: normalized,
    origin: effectiveOrigin,
    http_status: res.status,
    blocked_by_waf: false,
    waf_provider: null,
    waf_reason: null,
    unverified: false,
    title,
    title_length: title?.length ?? 0,
    h1,
    monetization: Array.from(monetization),
    pricing_signals: pricingSignals,
    ads_txt_entries: adsTxtEntries,
    tech_stack: Array.from(tech),
    seo_geo: {
      has_robots_txt: hasRobots,
      has_llms_txt: hasLlms,
      has_sitemap_in_robots: hasSitemapInRobots,
      has_sitemap_xml: hasSitemapXml,
      sitemap_url_count: sitemapUrlCount,
      is_sitemap_index: isSitemapIndex,
      has_canonical: /<link[^>]+rel=["']canonical["']/i.test(html),
      has_pricing_link: hasPricingLink,
      jsonld_types: Array.from(jsonldTypes),
    },
  }
  const monetizationClassification = classifyCompetitorMonetizationTier(baseReport)

  return {
    ...baseReport,
    ...monetizationClassification,
  }
}

export function normalizeSpyUrl(raw: string): string {
  const trimmed = raw.trim()
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

export function normalizeAndDedupeSpyUrls(rawUrls: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of rawUrls) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    let normalized = normalizeSpyUrl(trimmed)
    let dedupeKey = normalized.toLowerCase()
    try {
      const parsed = new URL(normalized)
      parsed.hash = ''
      dedupeKey = parsed.href
      normalized = normalized.replace(/#.*$/, '')
    } catch {
      // Keep lowercased normalized string for malformed URLs so per-URL execution reports the error
    }
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    out.push(normalized)
  }
  return out
}

export function parseSpyUrlsFlag(rawValues: readonly string[]): string[] {
  const tokens: string[] = []
  for (const raw of rawValues) {
    for (const part of raw.split(/[\s,]+/)) {
      const trimmed = part.trim()
      if (trimmed) tokens.push(trimmed)
    }
  }
  return tokens
}

export async function runCompetitorSpyBatch(
  rawUrls: readonly string[],
  opts?: { concurrency?: number; fetchImpl?: FetchLike },
): Promise<CompetitorSpyBatchReport> {
  const urls = normalizeAndDedupeSpyUrls(rawUrls)
  if (urls.length === 0) {
    throw new CliExecutionError({
      code: 'MISSING_URL',
      category: 'args',
      reason: 'Required --url <https://...> or --urls <u1,u2,...> is missing.',
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }
  if (urls.length > MAX_BATCH_SPY_URLS) {
    throw new CliExecutionError({
      code: 'SPY_BATCH_LIMIT_EXCEEDED',
      category: 'args',
      reason: `Batch spy supports at most ${MAX_BATCH_SPY_URLS} unique URLs per request (received ${urls.length}).`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  const rawConcurrency = opts?.concurrency ?? DEFAULT_SPY_BATCH_CONCURRENCY
  const concurrency = Math.max(
    1,
    Math.min(
      Number.isFinite(rawConcurrency) ? Math.floor(rawConcurrency) : DEFAULT_SPY_BATCH_CONCURRENCY,
      MAX_SPY_BATCH_CONCURRENCY,
    ),
  )

  const results = await runWithConcurrency<string, CompetitorSpyBatchItem>(
    urls,
    concurrency,
    async (targetUrl) => {
      try {
        const report = await runCompetitorSpy(targetUrl, { fetchImpl: opts?.fetchImpl })
        if (report.blocked_by_waf) {
          return {
            url: report.url,
            ok: false,
            data: report,
            error: `Blocked by WAF (${report.waf_provider ?? 'unknown'}, HTTP ${report.http_status}) — SEO/GEO signals unverified`,
          }
        }
        if (report.unverified || report.http_status >= 400) {
          return {
            url: report.url,
            ok: false,
            data: report,
            error: `HTTP ${report.http_status}`,
          }
        }
        return {
          url: report.url,
          ok: true,
          data: report,
          error: null,
        }
      } catch (err) {
        const message =
          err instanceof CliExecutionError
            ? err.reason
            : err instanceof Error
              ? err.message
              : String(err)
        return {
          url: targetUrl,
          ok: false,
          data: null,
          error: message,
        }
      }
    },
  )

  const succeededReports = results
    .filter(
      (
        item,
      ): item is CompetitorSpyBatchItem & {
        ok: true
        data: CompetitorSpyReport & { seo_geo: CompetitorSpySeoGeo; pricing_signals: CompetitorPricingSignals }
      } =>
        item.ok &&
        item.data !== null &&
        !item.data.blocked_by_waf &&
        !item.data.unverified &&
        item.data.http_status < 400 &&
        item.data.seo_geo !== null &&
        item.data.pricing_signals !== null,
    )
    .map((item) => item.data)

  const monetizationSignals: Record<string, number> = {}
  const techSignals: Record<string, number> = {}
  const jsonldTypes: Record<string, number> = {}
  let hasRobotsCount = 0
  let hasLlmsCount = 0
  let hasSitemapXmlCount = 0
  let hasCanonicalCount = 0
  let hasPricingLinkCount = 0
  let totalTitleLength = 0
  let titleDenominatorCount = 0
  let totalSitemapUrls = 0
  let sitemapAvgDenominatorCount = 0

  for (const rep of succeededReports) {
    if (rep.title !== null) {
      totalTitleLength += rep.title_length
      titleDenominatorCount++
    }
    if (rep.seo_geo.has_sitemap_xml && !rep.seo_geo.is_sitemap_index) {
      totalSitemapUrls += rep.seo_geo.sitemap_url_count
      sitemapAvgDenominatorCount++
    }
    if (rep.seo_geo.has_robots_txt) hasRobotsCount++
    if (rep.seo_geo.has_llms_txt) hasLlmsCount++
    if (rep.seo_geo.has_sitemap_xml) hasSitemapXmlCount++
    if (rep.seo_geo.has_canonical) hasCanonicalCount++
    if (rep.seo_geo.has_pricing_link) hasPricingLinkCount++
    for (const m of rep.monetization) {
      monetizationSignals[m] = (monetizationSignals[m] ?? 0) + 1
    }
    for (const t of rep.tech_stack) {
      techSignals[t] = (techSignals[t] ?? 0) + 1
    }
    for (const j of rep.seo_geo.jsonld_types) {
      jsonldTypes[j] = (jsonldTypes[j] ?? 0) + 1
    }
  }

  const succeededCount = succeededReports.length
  const failedCount = results.length - succeededCount

  return {
    batch: true,
    total: results.length,
    succeeded: succeededCount,
    failed: failedCount,
    concurrency,
    results,
    comparison: {
      titles: succeededReports.map((r) => ({
        url: r.url,
        title: r.title,
        h1: r.h1,
        title_length: r.title_length,
      })),
      pricing_signals: succeededReports.map((r) => ({
        url: r.url,
        has_pricing_link: r.seo_geo.has_pricing_link,
        pricing_url: r.pricing_signals.pricing_url,
        pricing_page_fetched: r.pricing_signals.pricing_page_fetched,
        monetization: r.monetization,
        monetization_tier: r.monetization_tier,
        free_utility_threat: r.free_utility_threat,
        models: r.pricing_signals.models,
        has_free_tier: r.pricing_signals.has_free_tier,
        has_subscription: r.pricing_signals.has_subscription,
        has_payg_credits: r.pricing_signals.has_payg_credits,
        detected_prices: r.pricing_signals.detected_prices,
        ads_txt_entries: r.ads_txt_entries,
      })),
      monetization_signals: monetizationSignals,
      tech_signals: techSignals,
      seo_geo_coverage: {
        has_robots_txt: hasRobotsCount,
        has_llms_txt: hasLlmsCount,
        has_sitemap_xml: hasSitemapXmlCount,
        has_canonical: hasCanonicalCount,
        has_pricing_link: hasPricingLinkCount,
        jsonld_types: jsonldTypes,
        avg_sitemap_url_count:
          sitemapAvgDenominatorCount > 0
            ? Math.round(totalSitemapUrls / sitemapAvgDenominatorCount)
            : 0,
      },
      avg_title_length:
        titleDenominatorCount > 0 ? Math.round(totalTitleLength / titleDenominatorCount) : 0,
    },
  }
}
