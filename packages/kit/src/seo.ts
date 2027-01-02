import { TargetEnv, TrackingRegistry } from '@aisaaskit/core'

export type PageIndexTier = 'indexable' | 'thin_play' | 'private' | 'low_richness'

export const DEFAULT_INDEXABLE_ROBOTS =
  'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1'

export interface PrimaryImageOfPageInput {
  url: string
  width?: number
  height?: number
  caption?: string
  alt?: string
}

export interface PageHeadMetaInput {
  title: string
  brandSuffix?: string
  description: string
  canonicalUrl: string
  env: TargetEnv
  indexTier?: PageIndexTier
  noindex?: boolean
  robots?: string
  alternates?: Array<{ hreflang: string; href: string }>
  hreflangLinks?: ReadonlyArray<{ hreflang: string; href: string }>
  defaultLocaleHref?: string
  primaryImageOfPage?: PrimaryImageOfPageInput
  /** Optional Bing Webmaster Tools verification token rendered as `<meta name="msvalidate.01">`. */
  bingSiteVerification?: string
}

export interface PageHeadMeta {
  title: string
  description: string
  canonical: string
  robots: string
  hreflangLinks: Array<{ rel: 'alternate'; hreflang: string; href: string }>
  primaryImageOfPage?: PrimaryImageOfPageInput
  bingSiteVerification?: string
}

function assertHttpUrl(raw: string, field: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`buildPageHeadMeta: "${field}" is not a valid URL: "${raw}"`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`buildPageHeadMeta: "${field}" must use http:// or https:// protocol: "${raw}"`)
  }
  return parsed.toString()
}

function normalizePrimaryImageOfPage(
  input: PrimaryImageOfPageInput,
  fieldPrefix = 'primaryImageOfPage',
): PrimaryImageOfPageInput {
  const url = assertHttpUrl(input.url, `${fieldPrefix}.url`)
  const out: PrimaryImageOfPageInput = { url }
  if (typeof input.width === 'number' && Number.isFinite(input.width) && input.width > 0) {
    out.width = Math.round(input.width)
  }
  if (typeof input.height === 'number' && Number.isFinite(input.height) && input.height > 0) {
    out.height = Math.round(input.height)
  }
  if (typeof input.caption === 'string' && input.caption.trim().length > 0) {
    out.caption = input.caption.trim()
  }
  if (typeof input.alt === 'string' && input.alt.trim().length > 0) {
    out.alt = input.alt.trim()
  }
  return out
}

/**
 * Generates Meta / Canonical / bidirectional hreflang / layered robots directives.
 * Non-production environments or explicit `noindex: true` ALWAYS enforce `noindex, nofollow`.
 * Indexable production pages default to `index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1`.
 * Thin `/play/`, private, and low-richness template pages default to `noindex, follow`.
 */
export function buildPageHeadMeta(input: PageHeadMetaInput): PageHeadMeta {
  const fullTitle = input.brandSuffix ? `${input.title}${input.brandSuffix}` : input.title
  const canonical = assertHttpUrl(input.canonicalUrl, 'canonicalUrl')

  let robots: string
  if (input.env !== 'production' || input.noindex === true) {
    robots = 'noindex, nofollow'
  } else if (typeof input.robots === 'string' && input.robots.trim().length > 0) {
    robots = input.robots.trim()
  } else {
    const tier = input.indexTier ?? 'indexable'
    robots = tier === 'indexable' ? DEFAULT_INDEXABLE_ROBOTS : 'noindex, follow'
  }

  const hreflangLinks: Array<{ rel: 'alternate'; hreflang: string; href: string }> = []
  let xDefaultIndex = -1
  const seenKeys = new Set<string>()
  const combinedAlternates: Array<{ hreflang: string; href: string; field: string }> = [
    ...(input.alternates ?? []).map((alt, i) => ({
      hreflang: alt.hreflang,
      href: alt.href,
      field: `alternates[${i}].href`,
    })),
    ...(input.hreflangLinks ?? []).map((alt, i) => ({
      hreflang: alt.hreflang,
      href: alt.href,
      field: `hreflangLinks[${i}].href`,
    })),
  ]

  for (const alt of combinedAlternates) {
    const href = assertHttpUrl(alt.href, alt.field)
    const lang = alt.hreflang.trim()
    if (!lang) continue
    if (lang.toLowerCase() === 'x-default') {
      if (xDefaultIndex === -1) {
        xDefaultIndex = hreflangLinks.length
        hreflangLinks.push({ rel: 'alternate', hreflang: 'x-default', href })
      } else {
        hreflangLinks[xDefaultIndex] = { rel: 'alternate', hreflang: 'x-default', href }
      }
    } else {
      const dedupeKey = `${lang.toLowerCase()}|${href}`
      if (seenKeys.has(dedupeKey)) continue
      seenKeys.add(dedupeKey)
      hreflangLinks.push({
        rel: 'alternate',
        hreflang: lang,
        href,
      })
    }
  }
  if (input.defaultLocaleHref) {
    const defaultHref = assertHttpUrl(input.defaultLocaleHref, 'defaultLocaleHref')
    if (xDefaultIndex === -1) {
      hreflangLinks.push({
        rel: 'alternate',
        hreflang: 'x-default',
        href: defaultHref,
      })
    } else {
      hreflangLinks[xDefaultIndex] = {
        rel: 'alternate',
        hreflang: 'x-default',
        href: defaultHref,
      }
    }
  }

  const primaryImageOfPage = input.primaryImageOfPage
    ? normalizePrimaryImageOfPage(input.primaryImageOfPage)
    : undefined
  const bingSiteVerification =
    typeof input.bingSiteVerification === 'string' && input.bingSiteVerification.trim().length > 0
      ? input.bingSiteVerification.trim()
      : undefined

  return {
    title: fullTitle,
    description: input.description,
    canonical,
    robots,
    hreflangLinks,
    ...(primaryImageOfPage ? { primaryImageOfPage } : {}),
    ...(bingSiteVerification ? { bingSiteVerification } : {}),
  }
}

export function buildImageObjectJsonLd(image: PrimaryImageOfPageInput): Record<string, unknown> {
  const normalized = normalizePrimaryImageOfPage(image)
  const caption = normalized.caption ?? normalized.alt
  return {
    '@type': 'ImageObject',
    url: normalized.url,
    contentUrl: normalized.url,
    ...(normalized.width !== undefined ? { width: normalized.width } : {}),
    ...(normalized.height !== undefined ? { height: normalized.height } : {}),
    ...(caption ? { caption } : {}),
  }
}

export function buildWebPagePrimaryImageJsonLd(params: {
  url: string
  name?: string
  description?: string
  primaryImageOfPage: PrimaryImageOfPageInput
}): Record<string, unknown> {
  const pageUrl = assertHttpUrl(params.url, 'url')
  const imageObj = buildImageObjectJsonLd(params.primaryImageOfPage)
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    url: pageUrl,
    ...(params.name ? { name: params.name } : {}),
    ...(params.description ? { description: params.description } : {}),
    primaryImageOfPage: imageObj,
    image: imageObj,
  }
}

export interface RenderPageHeadHtmlOptions {
  jsonLd?: ReadonlyArray<Record<string, unknown>>
  ogImage?: string
  ogType?: string
  twitterCard?: string
  primaryImageOfPage?: PrimaryImageOfPageInput
  hreflangLinks?: ReadonlyArray<{ hreflang: string; href: string }>
  bingSiteVerification?: string
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Serializes JSON-LD data safely for embedding inside `<script type="application/ld+json">`,
 * escaping `<`, `>`, `&`, U+2028, and U+2029 so script-breakout / HTML comment / JS line-separator
 * payloads cannot escape the script block while remaining 100% valid JSON.
 */
export function serializeJsonLdSafe(data: unknown): string {
  const raw = JSON.stringify(data) ?? 'null'
  return raw
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function hasPrimaryImageJsonLd(blocks?: ReadonlyArray<Record<string, unknown>>): boolean {
  if (!blocks || blocks.length === 0) return false
  const stack: unknown[] = [...blocks]
  while (stack.length > 0) {
    const item = stack.pop()
    if (Array.isArray(item)) {
      stack.push(...item)
      continue
    }
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      if ('primaryImageOfPage' in rec && rec.primaryImageOfPage) return true
      if (Array.isArray(rec['@graph'])) stack.push(...rec['@graph'])
    }
  }
  return false
}

/**
 * Renders HTML-escaped `<head>` SEO tags (title, description, canonical, robots, hreflang,
 * optional OpenGraph/Twitter tags, `primaryImageOfPage` ImageObject JSON-LD, and XSS-safe
 * `application/ld+json` blocks) for Worker SSR.
 */
export function renderPageHeadHtml(
  meta: PageHeadMeta,
  options?: RenderPageHeadHtmlOptions,
): string {
  const lines: string[] = [
    `<title>${escapeHtml(meta.title)}</title>`,
    `<meta name="description" content="${escapeHtml(meta.description)}" />`,
    `<link rel="canonical" href="${escapeHtml(meta.canonical)}" />`,
    `<meta name="robots" content="${escapeHtml(meta.robots)}" />`,
  ]
  const bingVerificationCode =
    (typeof options?.bingSiteVerification === 'string' && options.bingSiteVerification.trim()) ||
    (typeof meta.bingSiteVerification === 'string' && meta.bingSiteVerification.trim()) ||
    ''
  if (bingVerificationCode) {
    lines.push(`<meta name="msvalidate.01" content="${escapeHtml(bingVerificationCode)}" />`)
  }

  const mergedHreflangs: Array<{ hreflang: string; href: string }> = []
  const seenHreflang = new Set<string>()
  const pushHreflang = (langRaw: string, hrefRaw: string, field: string) => {
    const lang = langRaw.trim()
    if (!lang) return
    const href = assertHttpUrl(hrefRaw, field)
    const key = `${lang.toLowerCase()}|${href}`
    if (seenHreflang.has(key)) return
    seenHreflang.add(key)
    mergedHreflangs.push({ hreflang: lang, href })
  }
  for (let i = 0; i < meta.hreflangLinks.length; i++) {
    pushHreflang(meta.hreflangLinks[i].hreflang, meta.hreflangLinks[i].href, `meta.hreflangLinks[${i}].href`)
  }
  if (options?.hreflangLinks) {
    for (let i = 0; i < options.hreflangLinks.length; i++) {
      pushHreflang(
        options.hreflangLinks[i].hreflang,
        options.hreflangLinks[i].href,
        `options.hreflangLinks[${i}].href`,
      )
    }
  }

  for (const link of mergedHreflangs) {
    lines.push(
      `<link rel="alternate" hreflang="${escapeHtml(link.hreflang)}" href="${escapeHtml(link.href)}" />`,
    )
  }

  const primaryImage = options?.primaryImageOfPage
    ? normalizePrimaryImageOfPage(options.primaryImageOfPage, 'options.primaryImageOfPage')
    : meta.primaryImageOfPage
      ? normalizePrimaryImageOfPage(meta.primaryImageOfPage, 'meta.primaryImageOfPage')
      : undefined
  const effectiveOgImage = options?.ogImage ?? primaryImage?.url

  if (options?.ogType || effectiveOgImage) {
    lines.push(`<meta property="og:type" content="${escapeHtml(options?.ogType ?? 'website')}" />`)
    lines.push(`<meta property="og:title" content="${escapeHtml(meta.title)}" />`)
    lines.push(`<meta property="og:description" content="${escapeHtml(meta.description)}" />`)
    lines.push(`<meta property="og:url" content="${escapeHtml(meta.canonical)}" />`)
    if (effectiveOgImage) {
      lines.push(`<meta property="og:image" content="${escapeHtml(effectiveOgImage)}" />`)
      if (primaryImage && (!options?.ogImage || options.ogImage === primaryImage.url)) {
        if (primaryImage.width !== undefined) {
          lines.push(`<meta property="og:image:width" content="${primaryImage.width}" />`)
        }
        if (primaryImage.height !== undefined) {
          lines.push(`<meta property="og:image:height" content="${primaryImage.height}" />`)
        }
        if (primaryImage.alt) {
          lines.push(`<meta property="og:image:alt" content="${escapeHtml(primaryImage.alt)}" />`)
        }
      }
    }
  }

  if (options?.twitterCard || effectiveOgImage) {
    const card = options?.twitterCard ?? (effectiveOgImage ? 'summary_large_image' : 'summary')
    lines.push(`<meta name="twitter:card" content="${escapeHtml(card)}" />`)
    lines.push(`<meta name="twitter:title" content="${escapeHtml(meta.title)}" />`)
    lines.push(`<meta name="twitter:description" content="${escapeHtml(meta.description)}" />`)
    if (effectiveOgImage) {
      lines.push(`<meta name="twitter:image" content="${escapeHtml(effectiveOgImage)}" />`)
    }
  }

  const jsonLdBlocks: Array<Record<string, unknown>> = [...(options?.jsonLd ?? [])]
  if (primaryImage && !hasPrimaryImageJsonLd(jsonLdBlocks)) {
    jsonLdBlocks.push(
      buildWebPagePrimaryImageJsonLd({
        url: meta.canonical,
        name: meta.title,
        description: meta.description,
        primaryImageOfPage: primaryImage,
      }),
    )
  }

  for (const block of jsonLdBlocks) {
    lines.push(`<script type="application/ld+json">${serializeJsonLdSafe(block)}</script>`)
  }

  return lines.join('\n')
}

export interface WebApplicationJsonLdInput {
  name: string
  url: string
  description: string
  applicationCategory: string
  operatingSystem?: string
  price?: string
  priceCurrency?: string
}

export function buildWebApplicationJsonLd(input: WebApplicationJsonLdInput): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: input.name,
    url: input.url,
    description: input.description,
    applicationCategory: input.applicationCategory,
    operatingSystem: input.operatingSystem ?? 'Any',
    offers: {
      '@type': 'Offer',
      price: input.price ?? '0',
      priceCurrency: input.priceCurrency ?? 'USD',
    },
  }
}

export interface FaqItem {
  question: string
  answer: string
}

export function buildFaqPageJsonLd(items: readonly FaqItem[]): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.answer,
      },
    })),
  }
}

export interface HowToStep {
  name: string
  text: string
}

export function buildHowToJsonLd(params: {
  name: string
  description?: string
  steps: readonly HowToStep[]
}): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'HowTo',
    name: params.name,
    ...(params.description ? { description: params.description } : {}),
    step: params.steps.map((s, idx) => ({
      '@type': 'HowToStep',
      position: idx + 1,
      name: s.name,
      text: s.text,
    })),
  }
}

export interface BreadcrumbItem {
  name: string
  url: string
}

export function buildBreadcrumbListJsonLd(items: readonly BreadcrumbItem[]): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: item.name,
      item: item.url,
    })),
  }
}

export interface LlmsTxtItem {
  label: string
  url: string
  description?: string
}

export interface LlmsTxtSection {
  title: string
  items: readonly LlmsTxtItem[]
}

export interface LlmsTxtInput {
  name: string
  summary: string
  sections: readonly LlmsTxtSection[]
  notes?: readonly string[]
  sitemapUrl?: string
}

function assertNonEmptyLlmsText(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`buildLlmsTxt: "${field}" must be a non-empty string`)
  }
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized || normalized === 'undefined') {
    throw new Error(`buildLlmsTxt: "${field}" must be a non-empty string and cannot be "undefined"`)
  }
  return normalized
}

function assertValidHttpUrl(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`buildLlmsTxt: "${field}" must be a valid http(s):// URL`)
  }
  const raw = value.trim()
  if (!raw || raw === 'undefined') {
    throw new Error(`buildLlmsTxt: "${field}" must be a valid http(s):// URL`)
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`buildLlmsTxt: "${field}" is not a valid URL: "${raw}"`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`buildLlmsTxt: "${field}" must use http:// or https:// protocol: "${raw}"`)
  }
  if (/(?:^|[/?#&=])undefined(?:[/?#&=]|$)/.test(parsed.pathname + parsed.search + parsed.hash)) {
    throw new Error(`buildLlmsTxt: "${field}" contains literal "undefined" segment: "${raw}"`)
  }
  return raw
}

/**
 * Generates a standardized GEO `/llms.txt` Markdown document.
 * Validates all URLs (`http://` or `https://`) and prevents literal `undefined` leaks.
 */
export function buildLlmsTxt(input: LlmsTxtInput): string {
  const name = assertNonEmptyLlmsText(input?.name, 'name')
  const summary = assertNonEmptyLlmsText(input?.summary, 'summary')

  const lines: string[] = [`# ${name}`, '', `> ${summary}`]

  const sections = Array.isArray(input.sections) ? input.sections : []
  for (let sIdx = 0; sIdx < sections.length; sIdx++) {
    const section = sections[sIdx]
    const title = assertNonEmptyLlmsText(section?.title, `sections[${sIdx}].title`)
    const items = Array.isArray(section?.items) ? section.items : []
    if (items.length === 0) continue

    lines.push('', `## ${title}`, '')
    for (let iIdx = 0; iIdx < items.length; iIdx++) {
      const item = items[iIdx]
      const label = assertNonEmptyLlmsText(item?.label, `sections[${sIdx}].items[${iIdx}].label`)
      const url = assertValidHttpUrl(item?.url, `sections[${sIdx}].items[${iIdx}].url`)
      let descSuffix = ''
      if (item.description !== undefined && item.description !== null) {
        if (typeof item.description !== 'string') {
          throw new Error(`buildLlmsTxt: "sections[${sIdx}].items[${iIdx}].description" must be a string`)
        }
        const desc = item.description.replace(/\s+/g, ' ').trim()
        if (desc === 'undefined') {
          throw new Error(
            `buildLlmsTxt: "sections[${sIdx}].items[${iIdx}].description" cannot be literal "undefined"`,
          )
        }
        if (desc.length > 0) {
          descSuffix = `: ${desc}`
        }
      }
      const safeLabel = label.replace(/\]/g, '\\]')
      const safeUrl = url.replace(/\)/g, '%29')
      lines.push(`- [${safeLabel}](${safeUrl})${descSuffix}`)
    }
  }

  if (input.notes && input.notes.length > 0) {
    const normalizedNotes: string[] = []
    for (let nIdx = 0; nIdx < input.notes.length; nIdx++) {
      normalizedNotes.push(assertNonEmptyLlmsText(input.notes[nIdx], `notes[${nIdx}]`))
    }
    if (normalizedNotes.length > 0) {
      lines.push('', '## Notes', '')
      for (const note of normalizedNotes) {
        lines.push(`- ${note}`)
      }
    }
  }

  if (input.sitemapUrl !== undefined) {
    const sitemapUrl = assertValidHttpUrl(input.sitemapUrl, 'sitemapUrl').replace(/\)/g, '%29')
    lines.push('', '## Discovery', '', `- [Sitemap](${sitemapUrl})`)
  }

  return `${lines.join('\n')}\n`
}

export interface SeoGuardViolation {
  code:
    | 'TITLE_TOO_LONG'
    | 'TITLE_MISSING'
    | 'UNDEFINED_LEAK'
    | 'MALFORMED_JSONLD'
    | 'FAQ_JSONLD_MISMATCH'
    | 'MULTIPLE_H1'
    | 'MISSING_H1'
    | 'UNREGISTERED_DATA_TRACK'
    | 'DUPLICATE_MODULE_VERSION'
    | 'TRADEMARK_BLACKLIST'
  severity: 'error' | 'warning'
  message: string
  details?: Record<string, unknown>
}

export interface SeoStaticGuardInput {
  html: string
  titleMaxLength?: number
  visibleFaqs?: readonly FaqItem[]
  requireSingleH1?: boolean
  trackingRegistry?: TrackingRegistry
  registeredEvents?: readonly string[]
  trademarkBlacklist?: readonly string[]
}

export interface SeoStaticGuardReport {
  ok: boolean
  violations: SeoGuardViolation[]
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function stripTagsAndNormalize(html: string): string {
  return normalizeText(decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ')))
}

function extractDomDetailsFaqs(visibleHtml: string): FaqItem[] {
  const items: FaqItem[] = []
  const detailsRegex =
    /<details\b[^>]*>[\s\S]*?<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi
  let match: RegExpExecArray | null
  while ((match = detailsRegex.exec(visibleHtml)) !== null) {
    const question = stripTagsAndNormalize(match[1])
    const answer = stripTagsAndNormalize(match[2])
    if (question || answer) {
      items.push({ question, answer })
    }
  }
  return items
}

function collectJsonLdNodes(value: unknown, out: Record<string, unknown>[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectJsonLdNodes(item, out)
    }
    return
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    out.push(obj)
    if (Array.isArray(obj['@graph'])) {
      collectJsonLdNodes(obj['@graph'], out)
    }
  }
}

function hasJsonLdType(node: Record<string, unknown>, targetType: string): boolean {
  const t = node['@type']
  return t === targetType || (Array.isArray(t) && t.includes(targetType))
}

function extractJsonLdBlocksWithErrors(html: string): {
  blocks: Record<string, unknown>[]
  parseErrors: Array<{ index: number; error: string }>
} {
  const blocks: Record<string, unknown>[] = []
  const parseErrors: Array<{ index: number; error: string }> = []
  const regex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  let blockIndex = 0
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed: unknown = JSON.parse(match[1].trim())
      collectJsonLdNodes(parsed, blocks)
    } catch (err) {
      parseErrors.push({
        index: blockIndex,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    blockIndex += 1
  }
  return { blocks, parseErrors }
}

export function extractJsonLdBlocks(html: string): Record<string, unknown>[] {
  return extractJsonLdBlocksWithErrors(html).blocks
}

/**
 * Static SEO & GEO build guards:
 * 1. `<title>` length <= 60 chars (HTML-entity decoded, including brand suffix)
 * 2. Zero literal `undefined` (or `[object Object]`) leaks in rendered HTML
 * 3. Valid JSON-LD parsing & visible FAQ text exact-match vs `FAQPage` JSON-LD
 *    (explicit `visibleFaqs` or optional real DOM `<details><summary>` fallback)
 * 4. Single-`<h1>` check (always flags >1 `<h1>`; optionally flags missing `<h1>` when `requireSingleH1: true`)
 * 5. `data-track` event registration parity against `defineTracking`
 * 6. `?v=` module import uniqueness (no conflicting versions for the same asset/module path)
 * 7. Optional trademark blacklist check
 */
export function runSeoStaticGuards(input: SeoStaticGuardInput): SeoStaticGuardReport {
  const violations: SeoGuardViolation[] = []
  const maxTitleLen = input.titleMaxLength ?? 60

  // 1. Title budget check (decode HTML entities before measuring display length)
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(input.html)
  if (!titleMatch) {
    violations.push({
      code: 'TITLE_MISSING',
      severity: 'error',
      message: 'Missing <title> tag in rendered HTML',
    })
  } else {
    const titleText = normalizeText(decodeHtmlEntities(titleMatch[1]))
    if (titleText.length > maxTitleLen) {
      violations.push({
        code: 'TITLE_TOO_LONG',
        severity: 'error',
        message: `<title> length ${titleText.length} exceeds ${maxTitleLen}-character budget: "${titleText}"`,
        details: { length: titleText.length, max: maxTitleLen, title: titleText },
      })
    }
  }

  // 2. Literal `undefined` / `[object Object]` template leak check (strip <script> blocks first)
  const visibleHtml = input.html.replace(/<script[\s\S]*?<\/script>/gi, '')
  if (/\bundefined\b/.test(visibleHtml) || visibleHtml.includes('[object Object]')) {
    violations.push({
      code: 'UNDEFINED_LEAK',
      severity: 'error',
      message: 'Detected literal "undefined" or "[object Object]" leak in rendered HTML',
    })
  }

  // 2b. Single-<h1> check (always fail on multiple <h1>; fail on 0 <h1> when requireSingleH1 is set)
  const htmlWithoutStyles = visibleHtml.replace(/<style[\s\S]*?<\/style>/gi, '')
  const h1Matches = htmlWithoutStyles.match(/<h1(?:\s[^>]*)?>/gi) ?? []
  if (h1Matches.length > 1) {
    violations.push({
      code: 'MULTIPLE_H1',
      severity: 'error',
      message: `Expected at most one <h1> element, found ${h1Matches.length}`,
      details: { count: h1Matches.length },
    })
  } else if (input.requireSingleH1 && h1Matches.length === 0) {
    violations.push({
      code: 'MISSING_H1',
      severity: 'error',
      message: 'Missing <h1> element in rendered HTML',
      details: { count: 0 },
    })
  }

  // 3. JSON-LD syntax + Visible FAQ exact-match vs FAQPage JSON-LD
  const { blocks: jsonLdBlocks, parseErrors: jsonLdParseErrors } = extractJsonLdBlocksWithErrors(
    input.html,
  )
  for (const parseErr of jsonLdParseErrors) {
    violations.push({
      code: 'MALFORMED_JSONLD',
      severity: 'error',
      message: `Malformed application/ld+json block #${parseErr.index + 1}: ${parseErr.error}`,
      details: parseErr,
    })
  }

  const faqBlock = jsonLdBlocks.find((b) => hasJsonLdType(b, 'FAQPage'))
  const domFaqs =
    input.visibleFaqs === undefined && faqBlock ? extractDomDetailsFaqs(visibleHtml) : []
  const effectiveVisibleFaqs =
    input.visibleFaqs !== undefined
      ? input.visibleFaqs
      : domFaqs.length > 0
        ? domFaqs
        : undefined

  if (effectiveVisibleFaqs && effectiveVisibleFaqs.length > 0) {
    if (!faqBlock || !Array.isArray(faqBlock.mainEntity)) {
      violations.push({
        code: 'FAQ_JSONLD_MISMATCH',
        severity: 'error',
        message: 'Visible FAQ items present but no FAQPage JSON-LD block found',
      })
    } else {
      const ldItems = faqBlock.mainEntity.map((entry: unknown) => {
        const rec =
          entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
        const accepted =
          rec.acceptedAnswer && typeof rec.acceptedAnswer === 'object'
            ? (rec.acceptedAnswer as Record<string, unknown>)
            : undefined
        return {
          question: normalizeText(String(rec.name ?? '')),
          answer: normalizeText(String(accepted?.text ?? '')),
        }
      })
      const visibleNormalized = effectiveVisibleFaqs.map((f) => ({
        question: normalizeText(f.question),
        answer: normalizeText(f.answer),
      }))

      if (ldItems.length !== visibleNormalized.length) {
        violations.push({
          code: 'FAQ_JSONLD_MISMATCH',
          severity: 'error',
          message: `FAQ count mismatch: visible=${visibleNormalized.length}, FAQPage JSON-LD=${ldItems.length}`,
        })
      } else {
        for (let i = 0; i < visibleNormalized.length; i++) {
          if (
            visibleNormalized[i].question !== ldItems[i].question ||
            visibleNormalized[i].answer !== ldItems[i].answer
          ) {
            violations.push({
              code: 'FAQ_JSONLD_MISMATCH',
              severity: 'error',
              message: `FAQ item #${i + 1} visible text does not exact-match FAQPage JSON-LD`,
              details: { index: i, visible: visibleNormalized[i], jsonLd: ldItems[i] },
            })
          }
        }
      }
    }
  }

  // 4. `data-track` registration parity
  const allowedEvents = new Set<string>(
    input.trackingRegistry
      ? input.trackingRegistry.eventNames
      : (input.registeredEvents ?? []),
  )
  if (allowedEvents.size > 0) {
    const trackRegex = /\bdata-track=["']([^"']+)["']/gi
    let match: RegExpExecArray | null
    while ((match = trackRegex.exec(input.html)) !== null) {
      const eventName = match[1].trim()
      if (!allowedEvents.has(eventName)) {
        violations.push({
          code: 'UNREGISTERED_DATA_TRACK',
          severity: 'error',
          message: `data-track="${eventName}" is not registered in defineTracking`,
          details: { eventName },
        })
      }
    }
  }

  // 5. `?v=` module import uniqueness check (same module path must not be imported with different ?v= versions)
  const moduleVersions = new Map<string, Set<string>>()
  const versionRegex = /["']([^"'?#]+\.(?:m?js|ts|css))\?v=([^"'&#]+)["']/gi
  let verMatch: RegExpExecArray | null
  while ((verMatch = versionRegex.exec(input.html)) !== null) {
    const assetPath = verMatch[1]
    const version = verMatch[2]
    const seen = moduleVersions.get(assetPath) ?? new Set<string>()
    seen.add(version)
    moduleVersions.set(assetPath, seen)
  }
  for (const [assetPath, versions] of moduleVersions) {
    if (versions.size > 1) {
      violations.push({
        code: 'DUPLICATE_MODULE_VERSION',
        severity: 'error',
        message: `Conflicting ?v= versions for module "${assetPath}": ${[...versions].sort().join(', ')}`,
        details: { assetPath, versions: [...versions].sort() },
      })
    }
  }

  // 6. Optional trademark blacklist
  if (input.trademarkBlacklist && input.trademarkBlacklist.length > 0) {
    for (const term of input.trademarkBlacklist) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(visibleHtml)) {
        violations.push({
          code: 'TRADEMARK_BLACKLIST',
          severity: 'error',
          message: `Blacklisted trademark term "${term}" found in rendered HTML`,
          details: { term },
        })
      }
    }
  }

  return {
    ok: violations.every((v) => v.severity !== 'error'),
    violations,
  }
}

export type FontDisplayMode = 'optional' | 'swap' | 'fallback' | 'auto' | 'block'

export interface ZeroClsFontCssInput {
  /** Primary webfont family name, e.g. `"Inter"`. */
  family: string
  /** Metric-matched fallback `@font-face` name. Defaults to `${family} Fallback`. */
  fallbackFamily?: string
  /** Local system font name for `src: local(...)`, e.g. `"Arial"` or `"Helvetica Neue"`. */
  localFallback: string
  /** `size-adjust` percentage, e.g. `107.2` or `"107.2%"`. */
  sizeAdjust?: number | string
  /** `ascent-override` percentage, e.g. `90.2` or `"90.2%"`. */
  ascentOverride?: number | string
  /** `descent-override` percentage, e.g. `22.4` or `"22.4%"`. */
  descentOverride?: number | string
  /** `line-gap-override` percentage, e.g. `0` or `"0%"`. */
  lineGapOverride?: number | string
  /** `font-display` mode (defaults to `"swap"`; supports `"optional"` | `"swap"`). */
  fontDisplay?: FontDisplayMode
  /** Optional primary webfont URL (e.g. `"/fonts/inter-var.woff2"`) to also emit the primary `@font-face`. */
  src?: string
  /** Format hint for `src`, defaults to `"woff2"`. */
  format?: string
  /** `font-weight` descriptor, defaults to `"100 900"`. */
  weight?: string | number
  /** `font-style` descriptor, defaults to `"normal"`. */
  style?: string
  /** Optional `unicode-range` descriptor. */
  unicodeRange?: string
}

function escapeCssQuotedString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r|\n/g, ' ')
}

function formatCssPercent(value: number | string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`buildZeroClsFontCss: metric override must be a finite number, got ${value}`)
    }
    return `${value}%`
  }
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.endsWith('%') ? trimmed : `${trimmed}%`
}

/**
 * Generates metric-matched fallback `@font-face` CSS (`size-adjust`, `ascent-override`,
 * `descent-override`, optional `line-gap-override`, and `font-display: optional|swap`)
 * to eliminate Hero CLS during webfont loading.
 */
export function buildZeroClsFontCss(
  input: ZeroClsFontCssInput | readonly ZeroClsFontCssInput[],
): string {
  const entries = Array.isArray(input) ? input : [input]
  const blocks: string[] = []

  for (const entry of entries) {
    const family = entry.family.trim()
    const localFallback = entry.localFallback.trim()
    if (!family) {
      throw new Error('buildZeroClsFontCss: "family" must be a non-empty string')
    }
    if (!localFallback) {
      throw new Error('buildZeroClsFontCss: "localFallback" must be a non-empty string')
    }

    const fallbackFamily = (entry.fallbackFamily ?? `${family} Fallback`).trim()
    const fontDisplay = entry.fontDisplay ?? 'swap'
    const weight = entry.weight !== undefined ? String(entry.weight) : '100 900'
    const style = (entry.style ?? 'normal').trim() || 'normal'

    if (entry.src && entry.src.trim().length > 0) {
      const primaryLines: string[] = [
        '@font-face {',
        `  font-family: '${escapeCssQuotedString(family)}';`,
        `  src: url('${escapeCssQuotedString(entry.src.trim())}') format('${escapeCssQuotedString(entry.format ?? 'woff2')}');`,
        `  font-weight: ${weight};`,
        `  font-style: ${style};`,
        `  font-display: ${fontDisplay};`,
      ]
      if (entry.unicodeRange?.trim()) {
        primaryLines.push(`  unicode-range: ${entry.unicodeRange.trim()};`)
      }
      primaryLines.push('}')
      blocks.push(primaryLines.join('\n'))
    }

    const fallbackLines: string[] = [
      '@font-face {',
      `  font-family: '${escapeCssQuotedString(fallbackFamily)}';`,
      `  src: local('${escapeCssQuotedString(localFallback)}');`,
      `  font-weight: ${weight};`,
      `  font-style: ${style};`,
      `  font-display: ${fontDisplay};`,
    ]

    const sizeAdjust = formatCssPercent(entry.sizeAdjust)
    const ascentOverride = formatCssPercent(entry.ascentOverride)
    const descentOverride = formatCssPercent(entry.descentOverride)
    const lineGapOverride = formatCssPercent(entry.lineGapOverride)

    if (sizeAdjust) fallbackLines.push(`  size-adjust: ${sizeAdjust};`)
    if (ascentOverride) fallbackLines.push(`  ascent-override: ${ascentOverride};`)
    if (descentOverride) fallbackLines.push(`  descent-override: ${descentOverride};`)
    if (lineGapOverride) fallbackLines.push(`  line-gap-override: ${lineGapOverride};`)
    if (entry.unicodeRange?.trim()) {
      fallbackLines.push(`  unicode-range: ${entry.unicodeRange.trim()};`)
    }
    fallbackLines.push('}')
    blocks.push(fallbackLines.join('\n'))
  }

  return blocks.join('\n\n')
}

export interface PresetToolUtmParams {
  source?: string
  medium?: string
  campaign?: string
  content?: string
  term?: string
  utm_source?: string
  utm_medium?: string
  utm_campaign?: string
  utm_content?: string
  utm_term?: string
}

export type PresetToolValue =
  | string
  | Record<string, string | number | boolean | null | undefined>

/**
 * Builds a deterministic preset tool URL (relative or absolute) with encoded preset parameters
 * and optional UTM attribution query parameters.
 */
export function buildPresetToolUrl(
  basePath: string,
  preset: PresetToolValue,
  utm?: PresetToolUtmParams,
): string {
  const trimmedBase = basePath.trim()
  if (!trimmedBase) {
    throw new Error('buildPresetToolUrl: "basePath" must be non-empty')
  }

  const isAbsolute = /^https?:\/\//i.test(trimmedBase)
  const dummyOrigin = 'https://preset.invalid'
  const normalizedBase = isAbsolute
    ? trimmedBase
    : trimmedBase.startsWith('/')
      ? `${dummyOrigin}${trimmedBase}`
      : `${dummyOrigin}/${trimmedBase}`

  let parsed: URL
  try {
    parsed = new URL(normalizedBase)
  } catch {
    throw new Error(`buildPresetToolUrl: invalid basePath "${basePath}"`)
  }

  if (typeof preset === 'string') {
    const trimmedPreset = preset.trim()
    if (trimmedPreset.length > 0) {
      parsed.searchParams.set('preset', trimmedPreset)
    }
  } else if (preset && typeof preset === 'object') {
    for (const [key, val] of Object.entries(preset)) {
      if (val === undefined || val === null) continue
      const strVal = String(val).trim()
      if (strVal.length === 0) continue
      parsed.searchParams.set(key, strVal)
    }
  }

  if (utm) {
    const utmEntries: Array<[string, string | undefined]> = [
      ['utm_source', utm.utm_source ?? utm.source],
      ['utm_medium', utm.utm_medium ?? utm.medium],
      ['utm_campaign', utm.utm_campaign ?? utm.campaign],
      ['utm_content', utm.utm_content ?? utm.content],
      ['utm_term', utm.utm_term ?? utm.term],
    ]
    for (const [paramKey, paramVal] of utmEntries) {
      if (paramVal && paramVal.trim().length > 0) {
        parsed.searchParams.set(paramKey, paramVal.trim())
      }
    }
  }

  if (isAbsolute) {
    return parsed.toString()
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}

export interface HreflangAlternateLink {
  hreflang: string
  href: string
}

export interface HreflangPageEntry {
  url: string
  /** Optional declared locale code for this page (e.g. `"en"`, `"es"`, `"ru"`). */
  locale?: string
  alternates: readonly HreflangAlternateLink[]
}

export interface HreflangReciprocityIssue {
  code:
    | 'INVALID_URL'
    | 'DUPLICATE_HREFLANG'
    | 'MISSING_SELF_REFERENCE'
    | 'MISSING_TARGET_PAGE'
    | 'NON_RECIPROCAL_LINK'
  pageUrl: string
  hreflang: string
  targetUrl?: string
  message: string
}

export interface HreflangReciprocityReport {
  ok: boolean
  pagesChecked: number
  issues: HreflangReciprocityIssue[]
}

function tryNormalizeHreflangUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    u.hash = ''
    return u.toString()
  } catch {
    return null
  }
}

/**
 * Validates hreflang self-references and bidirectional reciprocity across a set of localized pages.
 * Detects missing self-references, duplicate hreflang declarations, missing target pages,
 * and one-way (non-reciprocal) hreflang links.
 */
export function validateHreflangReciprocity(
  pages: readonly HreflangPageEntry[],
): HreflangReciprocityReport {
  const issues: HreflangReciprocityIssue[] = []
  const normalizedPages = new Map<
    string,
    {
      rawUrl: string
      locale?: string
      alternates: Array<{ hreflang: string; normalizedLang: string; href: string }>
    }
  >()

  for (const page of pages) {
    const normUrl = tryNormalizeHreflangUrl(page.url)
    if (!normUrl) {
      issues.push({
        code: 'INVALID_URL',
        pageUrl: page.url,
        hreflang: page.locale ?? '',
        message: `Page URL is not a valid http(s) URL: "${page.url}"`,
      })
      continue
    }

    const seenLangs = new Set<string>()
    const validAlts: Array<{ hreflang: string; normalizedLang: string; href: string }> = []
    for (const alt of page.alternates) {
      const normalizedLang = alt.hreflang.trim().toLowerCase()
      if (!normalizedLang) continue
      if (seenLangs.has(normalizedLang)) {
        issues.push({
          code: 'DUPLICATE_HREFLANG',
          pageUrl: normUrl,
          hreflang: alt.hreflang,
          targetUrl: alt.href,
          message: `Duplicate hreflang "${alt.hreflang}" declared on ${normUrl}`,
        })
      }
      seenLangs.add(normalizedLang)

      const normHref = tryNormalizeHreflangUrl(alt.href)
      if (!normHref) {
        issues.push({
          code: 'INVALID_URL',
          pageUrl: normUrl,
          hreflang: alt.hreflang,
          targetUrl: alt.href,
          message: `Invalid hreflang target URL "${alt.href}" on ${normUrl}`,
        })
        continue
      }
      validAlts.push({ hreflang: alt.hreflang, normalizedLang, href: normHref })
    }

    normalizedPages.set(normUrl, {
      rawUrl: page.url,
      locale: page.locale?.trim().toLowerCase(),
      alternates: validAlts,
    })
  }

  for (const [pageUrl, pageData] of normalizedPages) {
    // 1. Self-reference check
    const expectedLocale = pageData.locale
    const hasSelfRef = expectedLocale
      ? pageData.alternates.some(
          (a) => a.normalizedLang === expectedLocale && a.href === pageUrl,
        )
      : pageData.alternates.some(
          (a) => a.normalizedLang !== 'x-default' && a.href === pageUrl,
        )

    if (!hasSelfRef) {
      issues.push({
        code: 'MISSING_SELF_REFERENCE',
        pageUrl,
        hreflang: expectedLocale ?? 'self',
        targetUrl: pageUrl,
        message: expectedLocale
          ? `Page ${pageUrl} is missing self-referencing hreflang="${expectedLocale}" link`
          : `Page ${pageUrl} is missing a self-referencing hreflang link`,
      })
    }

    // 2. Reciprocity check against every other referenced alternate page
    for (const alt of pageData.alternates) {
      if (alt.href === pageUrl) continue
      const targetPage = normalizedPages.get(alt.href)
      if (!targetPage) {
        issues.push({
          code: 'MISSING_TARGET_PAGE',
          pageUrl,
          hreflang: alt.hreflang,
          targetUrl: alt.href,
          message: `Page ${pageUrl} links hreflang="${alt.hreflang}" to ${alt.href}, which is missing from the localized page set`,
        })
        continue
      }

      const targetLinksBack = targetPage.alternates.some((backAlt) => {
        if (backAlt.href !== pageUrl) return false
        if (expectedLocale) {
          return backAlt.normalizedLang === expectedLocale || backAlt.normalizedLang === 'x-default'
        }
        return true
      })

      if (!targetLinksBack) {
        issues.push({
          code: 'NON_RECIPROCAL_LINK',
          pageUrl,
          hreflang: alt.hreflang,
          targetUrl: alt.href,
          message: `Non-reciprocal hreflang: ${pageUrl} references ${alt.href} (${alt.hreflang}), but ${alt.href} does not link back to ${pageUrl}`,
        })
      }
    }
  }

  return {
    ok: issues.length === 0,
    pagesChecked: pages.length,
    issues,
  }
}

export const DEFAULT_UTF8_STATIC_TEXT_PATHS = [
  '/llms.txt',
  '/robots.txt',
  '/sitemap.xml',
] as const

export interface StaticTextUtf8HeaderRule {
  path: string
  contentType: string
}

export const STATIC_TEXT_UTF8_HEADER_RULES: readonly StaticTextUtf8HeaderRule[] = [
  { path: '/llms.txt', contentType: 'text/plain; charset=utf-8' },
  { path: '/robots.txt', contentType: 'text/plain; charset=utf-8' },
  { path: '/sitemap.xml', contentType: 'application/xml; charset=utf-8' },
]

const UTF8_TEXT_MEDIA_TYPES = new Set([
  'text/plain',
  'text/html',
  'text/xml',
  'text/markdown',
  'text/css',
  'application/xml',
  'application/json',
])

function defaultContentTypeForStaticPath(pathname?: string): string | undefined {
  if (!pathname) return undefined
  const lower = pathname.toLowerCase()
  if (lower.endsWith('.xml')) return 'application/xml; charset=utf-8'
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain; charset=utf-8'
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8'
  return undefined
}

/**
 * Ensures text/xml responses carry `; charset=utf-8` so Cloudflare Workers Static Assets
 * never serve `/llms.txt`, `/robots.txt`, or `/sitemap.xml` without an explicit UTF-8 charset.
 */
export function ensureUtf8TextContentType(response: Response, pathname?: string): Response {
  const existing = response.headers.get('content-type')
  if (existing) {
    if (/;\s*charset\s*=/i.test(existing)) {
      return response
    }
    const mediaType = existing.split(';')[0]?.trim().toLowerCase() ?? ''
    if (!UTF8_TEXT_MEDIA_TYPES.has(mediaType)) {
      return response
    }
    const headers = new Headers(response.headers)
    headers.set('content-type', `${existing.trim().replace(/;+\s*$/, '')}; charset=utf-8`)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  const fallback = defaultContentTypeForStaticPath(pathname)
  if (!fallback) return response
  const headers = new Headers(response.headers)
  headers.set('content-type', fallback)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

export interface Utf8StaticTextMiddlewareContext {
  req: { url: string; path?: string }
  res: Response
}

export interface Utf8StaticTextMiddlewareOptions {
  /** Pathnames to enforce `; charset=utf-8` on (defaults to `/llms.txt`, `/robots.txt`, `/sitemap.xml`). */
  paths?: readonly string[]
}

/**
 * Hono/Fetch-compatible middleware that guarantees `; charset=utf-8` on `/llms.txt`,
 * `/robots.txt`, and `/sitemap.xml` responses (preventing UTF-8 mojibake on Cloudflare Static Assets).
 */
export function createUtf8StaticTextMiddleware(
  options: Utf8StaticTextMiddlewareOptions = {},
): (c: Utf8StaticTextMiddlewareContext, next: () => Promise<void>) => Promise<void> {
  const targetPaths = new Set(
    (options.paths ?? DEFAULT_UTF8_STATIC_TEXT_PATHS).map((p) =>
      p.startsWith('/') ? p.toLowerCase() : `/${p.toLowerCase()}`,
    ),
  )

  return async (c, next) => {
    await next()
    if (!c.res) return
    let pathname = c.req.path
    if (!pathname) {
      try {
        pathname = new URL(c.req.url, 'https://example.invalid').pathname
      } catch {
        return
      }
    }
    if (!targetPaths.has(pathname.toLowerCase())) return
    c.res = ensureUtf8TextContentType(c.res, pathname)
  }
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function headersFileHasUtf8RuleForPath(content: string, path: string): boolean {
  const blockRegex = new RegExp(
    `^${escapeRegExpLiteral(path)}[ \\t]*\\r?\\n((?:[ \\t]+[^\\r\\n]+\\r?\\n?)*)`,
    'm',
  )
  const match = blockRegex.exec(content)
  if (!match) return false
  return /content-type\s*:\s*[^;\r\n]+;\s*charset\s*=\s*utf-8/i.test(match[1])
}

/**
 * Generates or idempotently augments a Cloudflare Pages/Workers Static Assets `public/_headers`
 * file so `/llms.txt`, `/robots.txt`, and `/sitemap.xml` always declare `; charset=utf-8`.
 */
export function buildStaticTextUtf8HeadersFile(
  existingContent = '',
  rules: readonly StaticTextUtf8HeaderRule[] = STATIC_TEXT_UTF8_HEADER_RULES,
): string {
  const normalizedExisting = existingContent.replace(/\r\n/g, '\n')
  const missingBlocks: string[] = []
  for (const rule of rules) {
    if (!headersFileHasUtf8RuleForPath(normalizedExisting, rule.path)) {
      missingBlocks.push(`${rule.path}\n  Content-Type: ${rule.contentType}`)
    }
  }
  if (missingBlocks.length === 0) {
    return normalizedExisting.endsWith('\n') || normalizedExisting.length === 0
      ? normalizedExisting
      : `${normalizedExisting}\n`
  }
  const trimmed = normalizedExisting.trimEnd()
  const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : ''
  return `${prefix}${missingBlocks.join('\n\n')}\n`
}

// ---------------------------------------------------------------------------
// Bing Permanent Verification & Static SEO UTF-8 Headers Middleware
// ---------------------------------------------------------------------------

const BING_SITE_AUTH_CODE_RE = /^[A-Za-z0-9_-]{8,128}$/

/**
 * Renders the canonical `/BingSiteAuth.xml` ownership verification payload for Bing Webmaster Tools.
 */
export function renderBingSiteAuthXml(code: string): string {
  const trimmed = typeof code === 'string' ? code.trim() : ''
  if (!trimmed || !BING_SITE_AUTH_CODE_RE.test(trimmed)) {
    throw new Error(
      'renderBingSiteAuthXml: code must be an 8-128 character alphanumeric/underscore/hyphen Bing verification token',
    )
  }
  return `<?xml version="1.0"?>\n<users>\n\t<user>${trimmed}</user>\n</users>\n`
}

const STATIC_SEO_PATH_RE =
  /^\/(?:robots\.txt|llms[^/]*\.txt|sitemap[^/]*\.xml|bingsiteauth\.xml)$/i

export function isStaticSeoTextPath(pathname: string): boolean {
  if (typeof pathname !== 'string' || !pathname) return false
  const normalized = pathname.startsWith('/') ? pathname : `/${pathname}`
  return STATIC_SEO_PATH_RE.test(normalized)
}

export interface StaticSeoHeadersMiddlewareOptions {
  /** Additional exact pathnames (case-insensitive) to enforce `; charset=utf-8` on. */
  extraPaths?: readonly string[]
  /** Optional custom matcher overriding the default `/robots.txt`, `/llms*.txt`, `/sitemap*.xml`, `/BingSiteAuth.xml` rule. */
  matchPath?: (pathname: string) => boolean
}

/**
 * Hono/Fetch-compatible middleware that enforces `; charset=utf-8` on all static SEO/GEO
 * text & XML discovery endpoints: `/robots.txt`, `/llms*.txt`, `/sitemap*.xml`, and `/BingSiteAuth.xml`.
 */
export function createStaticSeoHeadersMiddleware(
  options: StaticSeoHeadersMiddlewareOptions = {},
): (c: Utf8StaticTextMiddlewareContext, next: () => Promise<void>) => Promise<void> {
  const extraSet = new Set(
    (options.extraPaths ?? []).map((p) =>
      p.startsWith('/') ? p.toLowerCase() : `/${p.toLowerCase()}`,
    ),
  )

  return async (c, next) => {
    await next()
    if (!c.res) return
    let pathname = c.req.path
    if (!pathname) {
      try {
        pathname = new URL(c.req.url, 'https://example.invalid').pathname
      } catch {
        return
      }
    }
    const matched = options.matchPath
      ? options.matchPath(pathname)
      : isStaticSeoTextPath(pathname) || extraSet.has(pathname.toLowerCase())
    if (!matched) return
    c.res = ensureUtf8TextContentType(c.res, pathname)
  }
}

// ---------------------------------------------------------------------------
// Rich JSON-LD Builders (VideoObject, TechArticle, Pricing Offers), Multi-Year TCO,
// and Zero-Dependency SSR-Hydration-Safe Date Helpers
// ---------------------------------------------------------------------------

export interface VideoObjectJsonLdInput {
  name: string
  description: string
  thumbnailUrl: string | readonly string[]
  uploadDate: string
  contentUrl?: string
  embedUrl?: string
  url?: string
  /** ISO-8601 duration (e.g. `PT1M30S`). Overrides `durationSeconds` when provided. */
  duration?: string
  /** Duration in whole seconds; formatted automatically to ISO-8601 (`PT...S`) when `duration` is omitted. */
  durationSeconds?: number
  inLanguage?: string
  interactionCount?: number
  publisher?: {
    name: string
    url?: string
    logoUrl?: string
  }
}

function formatSecondsToIsoDuration(seconds: number): string | undefined {
  if (!Number.isFinite(seconds) || seconds < 0) return undefined
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  let out = 'PT'
  if (h > 0) out += `${h}H`
  if (m > 0) out += `${m}M`
  if (s > 0 || (h === 0 && m === 0)) out += `${s}S`
  return out
}

/**
 * Builds a Schema.org `VideoObject` JSON-LD block for product walkthroughs and demo videos.
 */
export function buildVideoObjectJsonLd(input: VideoObjectJsonLdInput): Record<string, unknown> {
  const thumbnails = (
    Array.isArray(input.thumbnailUrl) ? input.thumbnailUrl : [input.thumbnailUrl]
  ).map((u, idx) => assertHttpUrl(u, `thumbnailUrl[${idx}]`))
  if (thumbnails.length === 0) {
    throw new Error('buildVideoObjectJsonLd: at least one thumbnailUrl is required')
  }

  const duration =
    input.duration?.trim() ||
    (typeof input.durationSeconds === 'number'
      ? formatSecondsToIsoDuration(input.durationSeconds)
      : undefined)

  const publisherObj = input.publisher
    ? {
        '@type': 'Organization',
        name: input.publisher.name,
        ...(input.publisher.url ? { url: assertHttpUrl(input.publisher.url, 'publisher.url') } : {}),
        ...(input.publisher.logoUrl
          ? {
              logo: {
                '@type': 'ImageObject',
                url: assertHttpUrl(input.publisher.logoUrl, 'publisher.logoUrl'),
              },
            }
          : {}),
      }
    : undefined

  return {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name: input.name,
    description: input.description,
    thumbnailUrl: thumbnails.length === 1 ? thumbnails[0] : thumbnails,
    uploadDate: input.uploadDate,
    ...(input.url ? { url: assertHttpUrl(input.url, 'url') } : {}),
    ...(input.contentUrl ? { contentUrl: assertHttpUrl(input.contentUrl, 'contentUrl') } : {}),
    ...(input.embedUrl ? { embedUrl: assertHttpUrl(input.embedUrl, 'embedUrl') } : {}),
    ...(duration ? { duration } : {}),
    ...(input.inLanguage ? { inLanguage: input.inLanguage } : {}),
    ...(typeof input.interactionCount === 'number' && Number.isFinite(input.interactionCount)
      ? {
          interactionStatistic: {
            '@type': 'InteractionCounter',
            interactionType: { '@type': 'WatchAction' },
            userInteractionCount: Math.max(0, Math.floor(input.interactionCount)),
          },
        }
      : {}),
    ...(publisherObj ? { publisher: publisherObj } : {}),
  }
}

export interface TechArticleAuthorInput {
  name: string
  url?: string
  type?: 'Person' | 'Organization'
}

export interface TechArticleJsonLdInput {
  headline: string
  description: string
  url: string
  datePublished: string
  dateModified?: string
  author: string | TechArticleAuthorInput
  publisher?: {
    name: string
    url?: string
    logoUrl?: string
  }
  image?: string | PrimaryImageOfPageInput
  proficiencyLevel?: 'Beginner' | 'Intermediate' | 'Expert' | string
  dependencies?: string
  keywords?: readonly string[]
  about?: readonly string[]
  inLanguage?: string
}

/**
 * Builds a Schema.org `TechArticle` JSON-LD block for engineering guides, benchmarks, and docs.
 */
export function buildTechArticleJsonLd(input: TechArticleJsonLdInput): Record<string, unknown> {
  const canonicalUrl = assertHttpUrl(input.url, 'url')
  const authorObj =
    typeof input.author === 'string'
      ? { '@type': 'Organization', name: input.author }
      : {
          '@type': input.author.type ?? 'Person',
          name: input.author.name,
          ...(input.author.url ? { url: assertHttpUrl(input.author.url, 'author.url') } : {}),
        }

  const publisherObj = input.publisher
    ? {
        '@type': 'Organization',
        name: input.publisher.name,
        ...(input.publisher.url ? { url: assertHttpUrl(input.publisher.url, 'publisher.url') } : {}),
        ...(input.publisher.logoUrl
          ? {
              logo: {
                '@type': 'ImageObject',
                url: assertHttpUrl(input.publisher.logoUrl, 'publisher.logoUrl'),
              },
            }
          : {}),
      }
    : undefined

  const imageValue = input.image
    ? typeof input.image === 'string'
      ? assertHttpUrl(input.image, 'image')
      : buildImageObjectJsonLd(input.image)
    : undefined

  const keywords = input.keywords?.map((k) => k.trim()).filter(Boolean)
  const about = input.about?.map((a) => a.trim()).filter(Boolean)

  return {
    '@context': 'https://schema.org',
    '@type': 'TechArticle',
    headline: input.headline,
    description: input.description,
    url: canonicalUrl,
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': canonicalUrl,
    },
    datePublished: input.datePublished,
    dateModified: input.dateModified ?? input.datePublished,
    author: authorObj,
    ...(publisherObj ? { publisher: publisherObj } : {}),
    ...(imageValue ? { image: imageValue } : {}),
    ...(input.proficiencyLevel ? { proficiencyLevel: input.proficiencyLevel } : {}),
    ...(input.dependencies ? { dependencies: input.dependencies } : {}),
    ...(keywords && keywords.length > 0 ? { keywords: keywords.join(', ') } : {}),
    ...(about && about.length > 0
      ? { about: about.map((name) => ({ '@type': 'Thing', name })) }
      : {}),
    ...(input.inLanguage ? { inLanguage: input.inLanguage } : {}),
  }
}

export type PricingOfferBillingInterval = 'month' | 'year' | 'week' | 'day' | 'one_time'

export interface PricingOfferTierInput {
  name: string
  price: number | string
  priceCurrency?: string
  billingInterval?: PricingOfferBillingInterval
  description?: string
  url?: string
  sku?: string
  availability?: string
}

export interface PricingOffersJsonLdInput {
  name: string
  url: string
  description?: string
  itemType?: 'SoftwareApplication' | 'WebApplication' | 'Product' | 'Service'
  applicationCategory?: string
  operatingSystem?: string
  priceCurrency?: string
  offers: readonly PricingOfferTierInput[]
  /**
   * When `true` (default when `offers.length > 1`), wraps multiple tiers inside an
   * `AggregateOffer` with `lowPrice`, `highPrice`, `offerCount`, and nested `offers`.
   * Set `false` to emit a plain array of `Offer` objects.
   */
  wrapAggregateOffer?: boolean
}

const INTERVAL_UNIT_CODE: Record<Exclude<PricingOfferBillingInterval, 'one_time'>, string> = {
  month: 'MON',
  year: 'ANN',
  week: 'WEE',
  day: 'DAY',
}

function normalizeOfferPrice(raw: number | string): { numeric: number; formatted: string } {
  const num = typeof raw === 'number' ? raw : Number.parseFloat(String(raw).trim())
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`buildPricingOffersJsonLd: invalid offer price "${String(raw)}"`)
  }
  const formatted = Number.isInteger(num) ? String(num) : num.toFixed(2)
  return { numeric: num, formatted }
}

/**
 * Builds a Schema.org `SoftwareApplication`/`Product` JSON-LD block carrying multi-tier
 * `Offer` or `AggregateOffer` pricing metadata.
 */
export function buildPricingOffersJsonLd(
  input: PricingOffersJsonLdInput,
): Record<string, unknown> {
  if (!input.offers || input.offers.length === 0) {
    throw new Error('buildPricingOffersJsonLd: at least one pricing offer is required')
  }
  const canonicalUrl = assertHttpUrl(input.url, 'url')
  const defaultCurrency = (input.priceCurrency ?? 'USD').trim().toUpperCase()
  const itemType = input.itemType ?? 'SoftwareApplication'

  const parsedPrices: number[] = []
  const offerNodes = input.offers.map((tier, idx) => {
    const { numeric, formatted } = normalizeOfferPrice(tier.price)
    parsedPrices.push(numeric)
    const currency = (tier.priceCurrency ?? defaultCurrency).trim().toUpperCase()
    const offerUrl = tier.url ? assertHttpUrl(tier.url, `offers[${idx}].url`) : canonicalUrl

    const priceSpecification =
      tier.billingInterval && tier.billingInterval !== 'one_time'
        ? {
            '@type': 'UnitPriceSpecification',
            price: formatted,
            priceCurrency: currency,
            unitCode: INTERVAL_UNIT_CODE[tier.billingInterval],
          }
        : undefined

    return {
      '@type': 'Offer',
      name: tier.name,
      price: formatted,
      priceCurrency: currency,
      url: offerUrl,
      availability: tier.availability ?? 'https://schema.org/InStock',
      ...(tier.description ? { description: tier.description } : {}),
      ...(tier.sku ? { sku: tier.sku } : {}),
      ...(priceSpecification ? { priceSpecification } : {}),
    }
  })

  const useAggregate =
    input.wrapAggregateOffer !== undefined ? input.wrapAggregateOffer : offerNodes.length > 1

  let offersField: Record<string, unknown> | Array<Record<string, unknown>>
  if (offerNodes.length === 1 && !input.wrapAggregateOffer) {
    offersField = offerNodes[0]
  } else if (useAggregate) {
    const minPrice = Math.min(...parsedPrices)
    const maxPrice = Math.max(...parsedPrices)
    offersField = {
      '@type': 'AggregateOffer',
      lowPrice: Number.isInteger(minPrice) ? String(minPrice) : minPrice.toFixed(2),
      highPrice: Number.isInteger(maxPrice) ? String(maxPrice) : maxPrice.toFixed(2),
      priceCurrency: defaultCurrency,
      offerCount: offerNodes.length,
      offers: offerNodes,
    }
  } else {
    offersField = offerNodes
  }

  return {
    '@context': 'https://schema.org',
    '@type': itemType,
    name: input.name,
    url: canonicalUrl,
    ...(input.description ? { description: input.description } : {}),
    ...(input.applicationCategory ? { applicationCategory: input.applicationCategory } : {}),
    ...(itemType === 'SoftwareApplication' || itemType === 'WebApplication'
      ? { operatingSystem: input.operatingSystem ?? 'Any' }
      : {}),
    offers: offersField,
  }
}

export interface MultiYearTcoPlanInput {
  id: string
  name: string
  /** Monthly recurring cost per seat (in major currency units, e.g. USD). */
  monthlyPricePerSeat?: number
  /** Optional annual recurring cost per seat (takes precedence over `monthlyPricePerSeat * 12`). */
  annualPricePerSeat?: number
  /** Optional flat monthly base platform fee independent of seat count. */
  flatMonthlyFee?: number
  /** Optional monthly per-seat add-on fee (e.g. SSO / compliance / support). */
  addOnMonthlyPerSeat?: number
  /** One-time onboarding / implementation fee incurred in Year 1. */
  setupFee?: number
  /** Optional annual billing discount percentage (`0..100`) applied to `monthlyPricePerSeat * 12`. */
  annualDiscountPct?: number
  /** Optional yearly renewal price escalation percentage (compounded from Year 2 onward, e.g. `5` = 5%/yr). */
  annualEscalationPct?: number
}

export interface MultiYearTcoPlanBreakdown {
  id: string
  name: string
  yearlyBreakdown: Array<{ year: number; cost: number }>
  totalCost: number
  averageMonthlyCost: number
  costPerSeatPerMonth: number
  savingsVsHighest: number
  savingsPctVsHighest: number
}

export interface MultiYearTcoResult {
  seats: number
  years: number
  plans: MultiYearTcoPlanBreakdown[]
  cheapestPlanId: string | null
  highestCostPlanId: string | null
}

function roundCurrency2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

/**
 * Computes deterministic multi-year SaaS Total Cost of Ownership (TCO) across candidate plans
 * for comparison pages and interactive ROI calculators.
 */
export function computeMultiYearTco(
  plans: readonly MultiYearTcoPlanInput[],
  seats: number,
  years: number,
): MultiYearTcoResult {
  const safeSeats = Number.isFinite(seats) ? Math.max(1, Math.floor(seats)) : 1
  const safeYears = Number.isFinite(years) ? Math.max(1, Math.floor(years)) : 1
  const totalMonths = safeYears * 12

  const rawComputed = plans.map((plan) => {
    const discountPct =
      typeof plan.annualDiscountPct === 'number' && Number.isFinite(plan.annualDiscountPct)
        ? Math.min(100, Math.max(0, plan.annualDiscountPct))
        : 0
    const escalationPct =
      typeof plan.annualEscalationPct === 'number' && Number.isFinite(plan.annualEscalationPct)
        ? Math.max(0, plan.annualEscalationPct)
        : 0
    const baseSeatAnnual =
      typeof plan.annualPricePerSeat === 'number' && Number.isFinite(plan.annualPricePerSeat)
        ? Math.max(0, plan.annualPricePerSeat)
        : Math.max(0, plan.monthlyPricePerSeat ?? 0) * 12 * (1 - discountPct / 100)
    const flatAnnual = Math.max(0, plan.flatMonthlyFee ?? 0) * 12
    const addOnAnnual = Math.max(0, plan.addOnMonthlyPerSeat ?? 0) * 12 * safeSeats
    const setupFee = Math.max(0, plan.setupFee ?? 0)

    const yearlyBreakdown: Array<{ year: number; cost: number }> = []
    let totalCost = 0
    for (let y = 1; y <= safeYears; y++) {
      const factor = Math.pow(1 + escalationPct / 100, y - 1)
      const recurringYear = (baseSeatAnnual * safeSeats + flatAnnual + addOnAnnual) * factor
      const yearCost = roundCurrency2(recurringYear + (y === 1 ? setupFee : 0))
      yearlyBreakdown.push({ year: y, cost: yearCost })
      totalCost = roundCurrency2(totalCost + yearCost)
    }

    return {
      id: plan.id,
      name: plan.name,
      yearlyBreakdown,
      totalCost,
      averageMonthlyCost: roundCurrency2(totalCost / totalMonths),
      costPerSeatPerMonth: roundCurrency2(totalCost / (totalMonths * safeSeats)),
    }
  })

  const highestCost = rawComputed.reduce((max, p) => Math.max(max, p.totalCost), 0)
  const enriched: MultiYearTcoPlanBreakdown[] = rawComputed.map((p) => {
    const savingsVsHighest = roundCurrency2(Math.max(0, highestCost - p.totalCost))
    const savingsPctVsHighest =
      highestCost > 0 ? roundCurrency2((savingsVsHighest / highestCost) * 100) : 0
    return {
      ...p,
      savingsVsHighest,
      savingsPctVsHighest,
    }
  })

  let cheapestPlanId: string | null = null
  let highestCostPlanId: string | null = null
  if (enriched.length > 0) {
    let minItem = enriched[0]
    let maxItem = enriched[0]
    for (const item of enriched) {
      if (item.totalCost < minItem.totalCost) minItem = item
      if (item.totalCost > maxItem.totalCost) maxItem = item
    }
    cheapestPlanId = minItem.id
    highestCostPlanId = maxItem.id
  }

  return {
    seats: safeSeats,
    years: safeYears,
    plans: enriched,
    cheapestPlanId,
    highestCostPlanId,
  }
}

export interface DeterministicDateOptions {
  /** Build/SSR-pinned ISO date (`YYYY-MM-DD` or ISO-8601 timestamp). Used during SSR and initial hydration. */
  buildDateIso?: string | null
  /** Set `true` only after client hydration (e.g. inside `useEffect`) to switch to live `now`. */
  isClient?: boolean
  /** Optional clock value (`Date`, epoch ms, or getter) evaluated when `isClient` is true or `buildDateIso` is absent. */
  now?: Date | number | (() => Date | number)
  /** Optional fallback ISO date if both `buildDateIso` and `now` are missing/invalid. */
  fallbackDateIso?: string
}

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/

function normalizeToUtcDateIso(raw: string | Date | number | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const m = ISO_DATE_PREFIX_RE.exec(trimmed)
    if (m) {
      const year = Number.parseInt(m[1], 10)
      const month = Number.parseInt(m[2], 10)
      const day = Number.parseInt(m[3], 10)
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        const probe = new Date(Date.UTC(year, month - 1, day))
        if (
          probe.getUTCFullYear() === year &&
          probe.getUTCMonth() === month - 1 &&
          probe.getUTCDate() === day
        ) {
          return `${m[1]}-${m[2]}-${m[3]}`
        }
      }
      return null
    }
    const parsed = new Date(trimmed)
    if (Number.isNaN(parsed.getTime())) return null
    return formatDatePartsUtc(parsed)
  }
  const d = raw instanceof Date ? raw : new Date(raw)
  if (Number.isNaN(d.getTime())) return null
  return formatDatePartsUtc(d)
}

function formatDatePartsUtc(date: Date): string {
  const y = String(date.getUTCFullYear()).padStart(4, '0')
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Zero-dependency SSR hydration-safe date resolver (`YYYY-MM-DD`):
 * - On SSR / initial hydration (`isClient !== true`), returns the normalized `buildDateIso`
 *   without touching `new Date()`, preventing UTC midnight or timezone hydration mismatches.
 * - After client mount (`isClient === true`), resolves from `now` (defaulting to current UTC date)
 *   and falls back gracefully to `buildDateIso` / `fallbackDateIso`.
 */
export function resolveDeterministicDateIso(options: DeterministicDateOptions = {}): string {
  const normalizedBuild = normalizeToUtcDateIso(options.buildDateIso)
  if (!options.isClient && normalizedBuild) {
    return normalizedBuild
  }
  const resolvedNowRaw =
    typeof options.now === 'function' ? options.now() : options.now
  const normalizedNow =
    resolvedNowRaw !== undefined
      ? normalizeToUtcDateIso(resolvedNowRaw)
      : options.isClient || !normalizedBuild
        ? normalizeToUtcDateIso(new Date())
        : null
  if (normalizedNow) return normalizedNow
  if (normalizedBuild) return normalizedBuild
  const normalizedFallback = normalizeToUtcDateIso(options.fallbackDateIso)
  if (normalizedFallback) return normalizedFallback
  return formatDatePartsUtc(new Date())
}

export type DeterministicPeriodStyle =
  | 'month_year'
  | 'short_month_year'
  | 'quarter'
  | 'year'
  | 'iso_month'
  | 'long_date'
  | 'short_date'

const DETERMINISTIC_MONTHS_LONG = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const

const DETERMINISTIC_MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const

/**
 * Pure, locale/timezone-independent period formatter backed by fixed English month tables
 * (zero `Intl.DateTimeFormat` environment drift between Cloudflare Workers, Node SSR, and browsers).
 */
export function formatDeterministicPeriod(
  dateIso: string,
  style: DeterministicPeriodStyle = 'month_year',
): string {
  const normalized = normalizeToUtcDateIso(dateIso)
  if (!normalized) {
    throw new Error(`formatDeterministicPeriod: invalid ISO date "${dateIso}"`)
  }
  const [yearStr, monthStr, dayStr] = normalized.split('-')
  const monthIdx = Number.parseInt(monthStr, 10) - 1
  const dayNum = Number.parseInt(dayStr, 10)

  switch (style) {
    case 'month_year':
      return `${DETERMINISTIC_MONTHS_LONG[monthIdx]} ${yearStr}`
    case 'short_month_year':
      return `${DETERMINISTIC_MONTHS_SHORT[monthIdx]} ${yearStr}`
    case 'quarter':
      return `Q${Math.floor(monthIdx / 3) + 1} ${yearStr}`
    case 'year':
      return yearStr
    case 'iso_month':
      return `${yearStr}-${monthStr}`
    case 'long_date':
      return `${DETERMINISTIC_MONTHS_LONG[monthIdx]} ${dayNum}, ${yearStr}`
    case 'short_date':
      return `${DETERMINISTIC_MONTHS_SHORT[monthIdx]} ${dayNum}, ${yearStr}`
    default:
      return `${DETERMINISTIC_MONTHS_LONG[monthIdx]} ${yearStr}`
  }
}
