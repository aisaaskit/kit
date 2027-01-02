import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { EXIT_CODES, type TargetEnv } from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../../core/argv.js'
import {
  CliExecutionError,
  gateFailedResult,
  okResult,
  type CommandResult,
} from '../../../core/envelope.js'
import type { CommandContext } from '../../../core/registry.js'
import { getLinkedApp } from '../../../core/app-links.js'
import { parseYaml } from '../../../core/yaml.js'
import { fetchSafePublicUrl } from '../../discover/shared.js'
import type { PricingParityFinding, PricingParityReport } from './types.js'
import { QA_PRICING_PARITY_SPEC } from './specs.js'
import { resolveSmokeTargetUrl } from './shared.js'
import { ensureFreshDistForServe, withEphemeralLocalServer } from './server.js'

export interface PricingTierConfig {
  id?: string
  name: string
  price?: number | string | null
  interval?: string
  aliases?: string[]
}

export interface PricingParityConfig {
  tiers?: PricingTierConfig[]
  forbidden_legacy_prices?: string[]
  checkout_paths?: string[]
}

export interface PricingCtaProbeResult {
  href: string
  resolved_url: string
  status_code: number
  ok: boolean
  source: string
}

export interface AnalyzePricingParityOptions {
  config?: PricingParityConfig
  llmsTxt?: string | null
  ctaProbes?: PricingCtaProbeResult[]
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripHtmlForParity(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&ndash;|&#8211;/gi, '–')
    .replace(/&mdash;|&#8212;/gi, '—')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizePriceNumber(raw: number | string | null | undefined): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return String(Number(raw))
  }
  if (typeof raw === 'string') {
    const m = /\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/.exec(raw.trim())
    if (m) {
      const numeric = Number(`${m[1]!.replace(/,/g, '')}${m[2] ? `.${m[2]}` : ''}`)
      if (Number.isFinite(numeric) && numeric > 0) return String(numeric)
    }
  }
  return null
}

function normalizeBillingInterval(raw: string | undefined | null): 'month' | 'year' | null {
  if (!raw) return null
  const lower = raw.trim().toLowerCase()
  if (lower === 'mo' || lower === 'month' || lower === 'monthly') return 'month'
  if (
    lower === 'yr' ||
    lower === 'year' ||
    lower === 'yearly' ||
    lower === 'annual' ||
    lower === 'annually'
  ) {
    return 'year'
  }
  return null
}

function extractStringArrayFromSource(source: string, keyPattern: RegExp): string[] {
  const m = keyPattern.exec(source)
  if (!m?.[1]) return []
  return Array.from(m[1].matchAll(/['"`]([^'"`]+)['"`]/g))
    .map((x) => x[1]!.trim())
    .filter(Boolean)
}

/**
 * Loads project pricing tiers and `forbidden_legacy_prices` from `shared/pricing.ts`,
 * `aisaas.config.ts`, and `.aisaas/profile.yaml` so pricing-parity stays 100% config-driven.
 */
export function loadProjectPricingParityConfig(projectDir: string): PricingParityConfig {
  const dir = resolve(projectDir)
  const tiers: PricingTierConfig[] = []
  const seenTierNames = new Set<string>()
  const forbiddenPrices = new Set<string>()
  const checkoutPaths = new Set<string>()

  const addTier = (tier: PricingTierConfig) => {
    const norm = tier.name.trim().toLowerCase()
    const intervalKey = normalizeBillingInterval(tier.interval) ?? ''
    const dedupKey = `${norm}::${intervalKey}`
    if (!norm || seenTierNames.has(dedupKey)) return
    seenTierNames.add(dedupKey)
    tiers.push(tier)
  }

  // 1. Scan shared/pricing.ts (or src/shared/pricing.ts, web/src/shared/pricing.ts)
  const pricingCandidates = [
    resolve(dir, 'shared', 'pricing.ts'),
    resolve(dir, 'src', 'shared', 'pricing.ts'),
    resolve(dir, 'web', 'src', 'shared', 'pricing.ts'),
    resolve(dir, 'shared', 'pricing.js'),
  ]
  for (const abs of pricingCandidates) {
    if (!existsSync(abs)) continue
    try {
      const src = readFileSync(abs, 'utf8')
      for (const p of extractStringArrayFromSource(
        src,
        /(?:forbidden_legacy_prices|forbiddenLegacyPrices|FORBIDDEN_LEGACY_PRICES)\s*(?::[^=]+)?=\s*\[([\s\S]*?)\]/,
      )) {
        forbiddenPrices.add(p)
      }
      // Parse tier objects `{ name: 'Pro', price: 29 }` / `{ id: 'pro', name: 'Pro', monthlyPrice: 29 }`
      const objRe = /\{[^{}]{0,400}\}/g
      for (const m of src.matchAll(objRe)) {
        const block = m[0]
        const nameMatch = /\bname\s*:\s*['"`]([^'"`]{2,40})['"`]/.exec(block)
        const priceMatch =
          /\b(?:price|monthlyPrice|monthly_price|amount|priceUsd|price_usd)\s*:\s*(?:['"`]\$?(\d+(?:\.\d{1,2})?)[^'"`]*['"`]|(\d+(?:\.\d{1,2})?))/.exec(
            block,
          )
        if (!nameMatch?.[1]) continue
        const rawPrice = priceMatch?.[1] ?? priceMatch?.[2]
        const priceNum = rawPrice ? Number(rawPrice) : null
        if (priceNum !== null && priceNum > 0) {
          addTier({
            name: nameMatch[1].trim(),
            price: priceNum,
          })
        }
      }
    } catch {
      // ignore unreadable pricing file
    }
  }

  // 2. Scan aisaas.config.ts
  const configPath = resolve(dir, 'aisaas.config.ts')
  if (existsSync(configPath)) {
    try {
      const cfg = readFileSync(configPath, 'utf8')
      for (const p of extractStringArrayFromSource(
        cfg,
        /(?:forbidden_legacy_prices|forbiddenLegacyPrices)\s*:\s*\[([\s\S]*?)\]/,
      )) {
        forbiddenPrices.add(p)
      }
      for (const p of extractStringArrayFromSource(
        cfg,
        /(?:checkout_paths|checkoutPaths)\s*:\s*\[([\s\S]*?)\]/,
      )) {
        checkoutPaths.add(p)
      }
    } catch {
      // ignore
    }
  }

  // 3. Scan .aisaas/profile.yaml
  const profilePath = resolve(dir, '.aisaas', 'profile.yaml')
  if (existsSync(profilePath)) {
    try {
      const prof = parseYaml(readFileSync(profilePath, 'utf8'))
      const pricingBlock =
        prof.pricing && typeof prof.pricing === 'object' && !Array.isArray(prof.pricing)
          ? (prof.pricing as Record<string, unknown>)
          : null
      const rawForbidden = Array.isArray(pricingBlock?.forbidden_legacy_prices)
        ? pricingBlock.forbidden_legacy_prices
        : Array.isArray(prof.forbidden_legacy_prices)
          ? prof.forbidden_legacy_prices
          : []
      for (const p of rawForbidden) {
        if (typeof p === 'string' && p.trim()) forbiddenPrices.add(p.trim())
      }
      const rawTiers = Array.isArray(pricingBlock?.tiers)
        ? pricingBlock.tiers
        : Array.isArray(prof.pricing_tiers)
          ? prof.pricing_tiers
          : []
      for (const t of rawTiers) {
        if (!t || typeof t !== 'object' || Array.isArray(t)) continue
        const rec = t as Record<string, unknown>
        if (typeof rec.name === 'string' && rec.name.trim()) {
          addTier({
            id: typeof rec.id === 'string' ? rec.id.trim() : undefined,
            name: rec.name.trim(),
            price:
              typeof rec.price === 'number' || typeof rec.price === 'string' ? rec.price : null,
            interval: typeof rec.interval === 'string' ? rec.interval.trim() : undefined,
            aliases: Array.isArray(rec.aliases)
              ? rec.aliases.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
              : undefined,
          })
        }
      }
    } catch {
      // ignore malformed yaml
    }
  }

  return {
    ...(tiers.length > 0 ? { tiers } : {}),
    ...(forbiddenPrices.size > 0 ? { forbidden_legacy_prices: Array.from(forbiddenPrices) } : {}),
    ...(checkoutPaths.size > 0 ? { checkout_paths: Array.from(checkoutPaths) } : {}),
  }
}

export function extractPricingCheckoutCtaLinks(
  pricingHtml: string,
  extraPaths: readonly string[] = [],
): Array<{ href: string; source: string }> {
  const found: Array<{ href: string; source: string }> = []
  const seen = new Set<string>()
  const addLink = (rawHref: string, source: string) => {
    const href = rawHref.trim()
    if (!href || href.startsWith('#') || /^javascript:|^mailto:/i.test(href)) return
    if (seen.has(href)) return
    seen.add(href)
    found.push({ href, source })
  }

  const checkoutHrefRe =
    /(?:\/pro-checkout\b|\/checkout\b|credits[_-]pack\b|\/buy\b|\/upgrade\b|\/api\/billing\/checkout\b|\/billing\/checkout\b)/i
  const ctaTextRe = /\b(?:buy|checkout|upgrade|get\s+pro|start\s+pro|buy\s+credits|credit\s+pack|subscribe)\b/i

  for (const m of pricingHtml.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1] ?? ''
    const innerText = stripHtmlForParity(m[2] ?? '')
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)
    if (!hrefMatch?.[1]) continue
    const href = hrefMatch[1].trim()
    if (checkoutHrefRe.test(href) || (ctaTextRe.test(innerText) && href.startsWith('/'))) {
      addLink(href, 'pricing_cta')
    }
  }

  // Also detect checkout links referenced in data-href / form action
  for (const m of pricingHtml.matchAll(/\b(?:data-href|action)\s*=\s*["']([^"']+)["']/gi)) {
    const href = (m[1] ?? '').trim()
    if (checkoutHrefRe.test(href)) {
      addLink(href, 'pricing_checkout_attr')
    }
  }

  for (const p of extraPaths) {
    if (p.trim()) addLink(p.trim(), 'configured_checkout_path')
  }

  return found
}

function extractNormalizedDollarAmounts(text: string): Map<number, string> {
  const out = new Map<number, string>()
  for (const m of text.matchAll(
    /\$(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*(?:\/\s*(?:mo|month|yr|year|pack|credits?))?/gi,
  )) {
    const numeric = Number(`${m[1]!.replace(/,/g, '')}${m[2] ? `.${m[2]}` : ''}`)
    if (Number.isFinite(numeric) && numeric > 0 && !out.has(numeric)) {
      out.set(numeric, `$${String(numeric)}`)
    }
  }
  return out
}

const PRICING_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const PRICING_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

async function fetchCtaSafely(
  resolvedUrl: string,
  baseOrigin: string,
  method: 'HEAD' | 'GET',
  fetchFn: typeof fetch,
  timeoutMs = 10_000,
): Promise<Response> {
  const parsedOrigin = new URL(baseOrigin).origin
  const parsedTarget = new URL(resolvedUrl, `${parsedOrigin}/`)
  const isSameOrigin = parsedTarget.origin === parsedOrigin
  const isLoopbackOrigin = PRICING_LOOPBACK_HOSTS.has(new URL(parsedOrigin).hostname.toLowerCase())

  const makeHeaders = (includeQa: boolean): Record<string, string> => ({
    ...(includeQa ? { 'X-AISaaS-QA': '1' } : {}),
    'User-Agent': 'aisaaskit-qa-pricing-parity/1.0',
  })

  if (isSameOrigin && isLoopbackOrigin) {
    let currentUrl = parsedTarget
    const deadline = Date.now() + timeoutMs
    for (let hop = 0; hop <= 3; hop += 1) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      }
      const res = await fetchFn(currentUrl.toString(), {
        method,
        redirect: 'manual',
        headers: makeHeaders(true),
        signal: AbortSignal.timeout(remaining),
      })
      if (!PRICING_REDIRECT_STATUSES.has(res.status)) {
        return res
      }
      const location = res.headers.get('location')
      if (!location) return res
      await res.body?.cancel().catch(() => {})
      if (hop >= 3) {
        throw new Error(`Too many redirects fetching ${resolvedUrl}`)
      }
      const nextUrl = new URL(location, currentUrl)
      if (nextUrl.origin !== parsedOrigin) {
        return fetchSafePublicUrl(
          nextUrl.toString(),
          { method, headers: makeHeaders(false) },
          Math.max(1, deadline - Date.now()),
          fetchFn,
          Math.max(0, 3 - hop - 1),
        )
      }
      currentUrl = nextUrl
    }
  }

  return fetchSafePublicUrl(
    parsedTarget.toString(),
    { method, headers: makeHeaders(isSameOrigin) },
    timeoutMs,
    fetchFn,
  )
}

export async function probePricingCheckoutCtas(
  origin: string,
  ctaLinks: ReadonlyArray<{ href: string; source: string }>,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<PricingCtaProbeResult[]> {
  const normalizedOrigin = origin.replace(/\/+$/, '')
  const parsedOrigin = new URL(normalizedOrigin).origin
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? 10_000
  const ctaProbes: PricingCtaProbeResult[] = []

  for (const cta of ctaLinks.slice(0, 12)) {
    let resolvedUrl: string
    try {
      const u = new URL(cta.href, `${parsedOrigin}/`)
      if (u.origin === parsedOrigin && !u.searchParams.has('utm_source')) {
        u.searchParams.set('utm_source', 'qa')
      }
      resolvedUrl = u.toString()
    } catch {
      continue
    }

    let statusCode = 0
    let ssrfBlocked = false
    try {
      const headRes = await fetchCtaSafely(resolvedUrl, parsedOrigin, 'HEAD', fetchFn, timeoutMs)
      statusCode = headRes.status
      await headRes.body?.cancel().catch(() => {})
      if (statusCode === 405 || statusCode === 404 || statusCode >= 500) {
        const getRes = await fetchCtaSafely(resolvedUrl, parsedOrigin, 'GET', fetchFn, timeoutMs)
        statusCode = getRes.status
        await getRes.body?.cancel().catch(() => {})
      }
    } catch (err) {
      if (err instanceof CliExecutionError && err.code === 'UNSAFE_PUBLIC_URL') {
        ssrfBlocked = true
        statusCode = 0
      } else {
        try {
          const getRes = await fetchCtaSafely(resolvedUrl, parsedOrigin, 'GET', fetchFn, timeoutMs)
          statusCode = getRes.status
          await getRes.body?.cancel().catch(() => {})
        } catch {
          statusCode = 0
        }
      }
    }

    const ok =
      !ssrfBlocked &&
      ((statusCode >= 200 && statusCode < 400) || statusCode === 401 || statusCode === 403)
    ctaProbes.push({
      href: cta.href,
      resolved_url: resolvedUrl,
      status_code: statusCode,
      ok,
      source: cta.source,
    })
  }

  return ctaProbes
}

const DEFAULT_GENERIC_TIER_NAMES = ['Starter', 'Basic', 'Lite', 'Plus', 'Pro', 'Team', 'Studio', 'Business']

export function analyzePricingParity(
  origin: string,
  pages: Array<{ path: string; url: string; status_code: number; html: string }>,
  opts: AnalyzePricingParityOptions = {},
): PricingParityReport {
  const findings: PricingParityFinding[] = []
  const pagesChecked = pages.map((p) => ({
    path: p.path,
    url: p.url,
    status_code: p.status_code,
    ok: p.status_code >= 200 && p.status_code < 400,
  }))

  const pricingPage = pages.find((p) => p.path === '/pricing' && p.status_code >= 200 && p.status_code < 400)
  const devPage = pages.find((p) => p.path === '/developers' && p.status_code >= 200 && p.status_code < 400)

  if (pricingPage && devPage) {
    const devText = stripHtmlForParity(devPage.html)
    const devOffersFreeApiKey =
      /free\s+(?:signed-in\s+)?(?:api\s*key|mcp\s*key|account.*api\s*key|google\s+sign-in.*api\s*key)/i.test(devText) ||
      /15\s*(?:extractions)?\/day.*free\s*(?:api|sign-in)/i.test(devText)
    if (devOffersFreeApiKey) {
      const apiRowMatch = /<tr[^>]*>[\s\S]*?(?:REST\s+API|MCP\s+Server)[\s\S]*?<\/tr>/i.exec(pricingPage.html)
      if (apiRowMatch) {
        const firstTd = /<td[^>]*>([\s\S]*?)<\/td>/i.exec(apiRowMatch[0])
        const freeCell = firstTd ? stripHtmlForParity(firstTd[1]) : ''
        if (/^(?:[-–—]|no|none|not included|paid only)$/i.test(freeCell)) {
          findings.push({
            id: 'parity.free_api_key_mismatch',
            severity: 'error',
            message: `/developers offers a free API/MCP key, but /pricing Free column still shows "${freeCell || '(empty)'}" for REST API / MCP.`,
            evidence: {
              pricing_free_cell: freeCell,
              developers_path: devPage.path,
              pricing_path: pricingPage.path,
            },
          })
        }
      }
    }
  }

  const config = opts.config ?? {}
  const configuredTiers = config.tiers ?? []
  const tierSpecs: PricingTierConfig[] =
    configuredTiers.length > 0
      ? configuredTiers
      : DEFAULT_GENERIC_TIER_NAMES.map((name) => ({ name }))

  // Build list of audited text documents (reachable pages + optional /llms.txt)
  const textDocs: Array<{ path: string; text: string }> = pages
    .filter((p) => p.status_code >= 200 && p.status_code < 400)
    .map((p) => ({ path: p.path, text: stripHtmlForParity(p.html) }))
  if (typeof opts.llmsTxt === 'string' && opts.llmsTxt.trim().length > 0) {
    textDocs.push({ path: '/llms.txt', text: opts.llmsTxt })
  }

  // 1. Config-driven & generic cross-page tier price consistency bucketed by (tier, interval)
  const checkedDriftBuckets = new Set<string>()
  for (const tier of tierSpecs) {
    const names = [tier.name, ...(tier.aliases ?? [])]
      .map((n) => n.trim())
      .filter(Boolean)
    if (names.length === 0) continue
    const nameGroup = names.map(escapeRegExp).join('|')
    const tierPriceRe = new RegExp(
      `\\b(?:${nameGroup})\\b[^$\\n]{0,30}\\$(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d{1,2}))?\\s*\\/\\s*(mo|month|yr|year)\\b`,
      'gi',
    )
    const observedByInterval = new Map<'month' | 'year', Map<string, Set<string>>>()
    for (const doc of textDocs) {
      for (const m of doc.text.matchAll(tierPriceRe)) {
        const numeric = Number(`${m[1]!.replace(/,/g, '')}${m[2] ? `.${m[2]}` : ''}`)
        const interval = normalizeBillingInterval(m[3])
        if (!Number.isFinite(numeric) || numeric <= 0 || !interval) continue
        const priceKey = String(numeric)
        if (!observedByInterval.has(interval)) {
          observedByInterval.set(interval, new Map())
        }
        const bucket = observedByInterval.get(interval)!
        if (!bucket.has(priceKey)) bucket.set(priceKey, new Set())
        bucket.get(priceKey)!.add(doc.path)
      }
    }

    const canonicalPrice = normalizePriceNumber(tier.price)
    const configuredInterval = normalizeBillingInterval(tier.interval)
    const tierKey = tier.name.trim().toLowerCase()

    for (const [interval, observedPrices] of observedByInterval.entries()) {
      const intervalSuffix = interval === 'year' ? '/yr' : '/mo'
      const appliesCanonical =
        Boolean(canonicalPrice) &&
        (configuredInterval === interval ||
          (configuredInterval === null &&
            (interval === 'month' || !observedByInterval.has('month'))))

      if (appliesCanonical && canonicalPrice) {
        const mismatchedPrices = [...observedPrices.keys()].filter(
          (p) => Number(p) !== Number(canonicalPrice),
        )
        if (mismatchedPrices.length > 0) {
          findings.push({
            id: 'parity.configured_tier_price_mismatch',
            severity: 'error',
            message: `Tier "${tier.name}" (${interval}) expects canonical price $${canonicalPrice}${intervalSuffix}, but live pages advertise ${mismatchedPrices.map((p) => `$${p}${intervalSuffix}`).join(', ')}.`,
            evidence: {
              tier: tier.name,
              interval,
              expected: `$${canonicalPrice}${intervalSuffix}`,
              observed: Object.fromEntries(
                [...observedPrices.entries()].map(([k, v]) => [`$${k}${intervalSuffix}`, [...v]]),
              ),
            },
          })
        }
      } else if (observedPrices.size > 1) {
        const driftKey = `${tierKey}::${interval}`
        if (!checkedDriftBuckets.has(driftKey)) {
          checkedDriftBuckets.add(driftKey)
          findings.push({
            id: 'parity.tier_price_drift',
            severity: 'error',
            message: `Conflicting "${tier.name}" (${interval}) prices found across pages: ${[...observedPrices.keys()].map((k) => `$${k}${intervalSuffix}`).join(' vs ')}.`,
            evidence: {
              tier: tier.name,
              interval,
              observed: Object.fromEntries(
                [...observedPrices.entries()].map(([k, v]) => [`$${k}${intervalSuffix}`, [...v]]),
              ),
            },
          })
        }
      }
    }
  }

  // 2. Forbidden legacy prices check (config-driven)
  const forbiddenLegacyPrices = (config.forbidden_legacy_prices ?? [])
    .map((p) => p.trim())
    .filter(Boolean)
  if (forbiddenLegacyPrices.length > 0) {
    for (const legacyPrice of forbiddenLegacyPrices) {
      const re = new RegExp(`(?<![0-9])${escapeRegExp(legacyPrice)}(?![0-9])`, 'i')
      const matchedPages = textDocs.filter((doc) => re.test(doc.text)).map((doc) => doc.path)
      if (matchedPages.length > 0) {
        findings.push({
          id: 'parity.forbidden_legacy_price',
          severity: 'error',
          message: `Forbidden legacy price "${legacyPrice}" still appears on: ${matchedPages.join(', ')}.`,
          evidence: {
            forbidden_price: legacyPrice,
            pages: matchedPages,
          },
        })
      }
    }
  }

  // 3. /pricing vs /llms.txt dollar-price consistency check (numerically normalized)
  if (pricingPage && typeof opts.llmsTxt === 'string' && opts.llmsTxt.trim().length > 0) {
    const pricingAmounts = extractNormalizedDollarAmounts(stripHtmlForParity(pricingPage.html))
    const llmsAmounts = extractNormalizedDollarAmounts(opts.llmsTxt)
    if (pricingAmounts.size > 0 && llmsAmounts.size > 0) {
      const staleInLlms: string[] = []
      for (const [num, formatted] of llmsAmounts.entries()) {
        if (!pricingAmounts.has(num)) {
          staleInLlms.push(formatted)
        }
      }
      if (staleInLlms.length > 0) {
        findings.push({
          id: 'parity.llms_pricing_mismatch',
          severity: 'error',
          message: `/llms.txt advertises price(s) [${staleInLlms.join(', ')}] not present on /pricing ([${[...pricingAmounts.values()].join(', ')}]).`,
          evidence: {
            pricing_prices: [...pricingAmounts.values()],
            llms_prices: [...llmsAmounts.values()],
            mismatched_in_llms: staleInLlms,
          },
        })
      }
    }
  }

  // 4. Purchase CTA & /pro-checkout / credits_pack reachability (non-404)
  const ctaProbes = opts.ctaProbes ?? []
  const brokenCtas = ctaProbes.filter((probe) => !probe.ok)
  if (brokenCtas.length > 0) {
    findings.push({
      id: 'parity.broken_checkout_cta',
      severity: 'error',
      message: `Pricing checkout/CTA link(s) returned broken status: ${brokenCtas
        .map((c) => `${c.href} (HTTP ${c.status_code})`)
        .join(', ')}.`,
      evidence: {
        broken_ctas: brokenCtas,
      },
    })
  }

  const reachableCount = pagesChecked.filter((p) => p.ok).length
  if (pagesChecked.length === 0 || reachableCount === 0) {
    findings.push({
      id: 'parity.no_reachable_pages',
      severity: 'error',
      message: `No pricing-parity pages were reachable at ${origin} (0/${pagesChecked.length} returned HTTP 2xx/3xx).`,
      evidence: {
        origin,
        pages_checked: pagesChecked.map((p) => ({ path: p.path, status_code: p.status_code })),
      },
    })
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length
  return {
    origin,
    pages_checked: pagesChecked,
    findings,
    passed: errorCount === 0,
    summary:
      reachableCount === 0
        ? `Pricing parity failed: 0/${pagesChecked.length} page(s) reachable at ${origin}.`
        : errorCount === 0
          ? `Pricing parity passed across ${reachableCount}/${pagesChecked.length} page(s).`
          : `Pricing parity failed (${errorCount} contradiction(s) across ${reachableCount}/${pagesChecked.length} reachable page(s)).`,
  }
}

export async function handleQaPricingParity(ctx: CommandContext): Promise<CommandResult> {
  const dir = resolve(ctx.cwd, getStringFlag(ctx.flags, 'dir') ?? '.')
  const serveFlag = getBooleanFlag(ctx.flags, 'serve')
  const noBuildFlag = getBooleanFlag(ctx.flags, 'no-build')
  let rawOrigin = getStringFlag(ctx.flags, 'url')?.trim()
  const appId = ctx.project ?? getStringFlag(ctx.flags, 'project')
  const rawEnv = ctx.env ?? getStringFlag(ctx.flags, 'env')
  const targetEnv: TargetEnv | undefined =
    rawEnv === 'sandbox' || rawEnv === 'production' || rawEnv === 'local'
      ? rawEnv
      : undefined

  if (!rawOrigin && !serveFlag && targetEnv) {
    const auto = resolveSmokeTargetUrl(dir, targetEnv, appId)
    if (auto) {
      rawOrigin = auto.url
    }
  }
  if (!rawOrigin && !serveFlag && (!targetEnv || targetEnv === 'production')) {
    const linkedDomain = appId ? getLinkedApp(appId)?.domain : undefined
    if (linkedDomain && linkedDomain.trim()) {
      const cleanHost = linkedDomain.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
      rawOrigin = `https://${cleanHost}`
    } else {
      const autoProd = resolveSmokeTargetUrl(dir, 'production', appId)
      if (autoProd) {
        rawOrigin = autoProd.url
      }
    }
  }
  if (!rawOrigin && !serveFlag) {
    throw new CliExecutionError({
      code: 'MISSING_ORIGIN',
      category: 'args',
      reason:
        targetEnv === 'sandbox'
          ? 'project qa pricing-parity --env sandbox could not resolve a sandbox URL from releases.json or wrangler.jsonc.'
          : 'project qa pricing-parity requires --url <origin>, --serve, --env sandbox with a project dir, or --project <id> with a linked domain.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint:
        targetEnv === 'sandbox'
          ? 'Pass --url <sandbox-url> or --serve --dir <project-dir>.'
          : 'Example: aisaaskit project qa pricing-parity --dir . --env sandbox --json (or --serve)',
    })
  }

  const rawPages = getStringFlag(ctx.flags, 'pages')?.trim() || '/pricing,/developers,/extension'
  const paths = rawPages
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => (p.startsWith('/') ? p : `/${p}`))

  const projectConfig = loadProjectPricingParityConfig(dir)
  const rawForbiddenFlag = getStringFlag(ctx.flags, 'forbidden-prices')?.trim()
  if (rawForbiddenFlag) {
    const merged = new Set(projectConfig.forbidden_legacy_prices ?? [])
    for (const part of rawForbiddenFlag.split(',')) {
      if (part.trim()) merged.add(part.trim())
    }
    projectConfig.forbidden_legacy_prices = Array.from(merged)
  }

  const runPricingParityForOrigin = async (originInput: string): Promise<PricingParityReport> => {
    const origin = originInput.replace(/\/+$/, '')
    const qaHeaders = {
      'X-AISaaS-QA': '1',
      'User-Agent': 'aisaaskit-qa-pricing-parity/1.0',
    }
    const fetched = await Promise.all(
      paths.map(async (p) => {
        const taggedUrl = new URL(p, `${origin}/`)
        if (!taggedUrl.searchParams.has('utm_source')) {
          taggedUrl.searchParams.set('utm_source', 'qa')
        }
        const url = taggedUrl.toString()
        try {
          const res = await fetch(url, {
            headers: qaHeaders,
            signal: AbortSignal.timeout(15_000),
          })
          const html = await res.text()
          return { path: p, url, status_code: res.status, html }
        } catch {
          return { path: p, url, status_code: 0, html: '' }
        }
      }),
    )

    // Probe /llms.txt for cross-document pricing consistency (QA-isolated)
    let llmsTxt: string | null = null
    try {
      const llmsUrl = new URL('/llms.txt', `${origin}/`)
      llmsUrl.searchParams.set('utm_source', 'qa')
      const llmsRes = await fetch(llmsUrl.toString(), {
        headers: qaHeaders,
        signal: AbortSignal.timeout(10_000),
      })
      if (llmsRes.ok) {
        const txt = await llmsRes.text()
        if (!/^\s*<!doctype\s+html\b|^\s*<html\b/i.test(txt)) {
          llmsTxt = txt
        }
      }
    } catch {
      llmsTxt = null
    }

    // Smoke-probe /pricing purchase CTAs and configured checkout paths (SSRF-safe, same-origin QA headers only)
    const pricingPage = fetched.find(
      (p) => p.path === '/pricing' && p.status_code >= 200 && p.status_code < 400,
    )
    const ctaLinks = pricingPage
      ? extractPricingCheckoutCtaLinks(pricingPage.html, projectConfig.checkout_paths ?? [])
      : []
    const ctaProbes = await probePricingCheckoutCtas(origin, ctaLinks)

    return analyzePricingParity(origin, fetched, {
      config: projectConfig,
      llmsTxt,
      ctaProbes,
    })
  }

  let report: PricingParityReport
  let notices: string[] = []
  if (serveFlag && !rawOrigin) {
    const serveBuildInfo = ensureFreshDistForServe(dir, { noBuild: noBuildFlag })
    if (serveBuildInfo?.warning) {
      notices = [serveBuildInfo.warning]
    }
    report = await withEphemeralLocalServer(dir, (baseUrl) =>
      runPricingParityForOrigin(baseUrl),
    )
  } else {
    report = await runPricingParityForOrigin(rawOrigin!)
  }

  if (!report.passed) {
    return gateFailedResult(
      QA_PRICING_PARITY_SPEC.id,
      report,
      report.summary,
      'QA_PRICING_PARITY_FAILED',
    )
  }
  return okResult(QA_PRICING_PARITY_SPEC.id, report, {
    verdict: 'passed',
    ...(notices.length > 0 ? { notices } : {}),
  })
}
