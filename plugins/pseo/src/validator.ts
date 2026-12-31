import type { FaqItem } from '@aisaaskit/kit/seo'
import type {
  PseoManifest,
  PseoPageEntry,
  PseoPageKind,
  PseoValidationIssue,
  PseoValidationReport,
} from './types.js'

const DEFAULT_MIN_WORDS_BY_KIND: Readonly<Record<PseoPageKind, number>> = {
  alternative: 300,
  comparison: 300,
  tool: 200,
  template: 180,
  guide: 250,
  landing: 180,
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  middot: '·',
  bull: '•',
}

export function decodeHtmlEntities(text: string): string {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&([a-z]+);/gi, (match, name: string) => {
      const replacement = NAMED_HTML_ENTITIES[name.toLowerCase()]
      return replacement !== undefined ? replacement : match
    })
}

export function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      case "'":
        return '&#39;'
      default:
        return ch
    }
  })
}

export function normalizeWhitespace(text: string): string {
  return decodeHtmlEntities(text).replace(/\s+/g, ' ').trim()
}

function stripTagsAndNormalize(html: string): string {
  return normalizeWhitespace(html.replace(/<[^>]+>/g, ' '))
}

/**
 * Counts meaningful words in plain text, Markdown, or HTML (supports both Latin words and CJK characters).
 */
export function countContentWords(content: string): number {
  if (!content || typeof content !== 'string') return 0
  const stripped = decodeHtmlEntities(
    content
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/```[\s\S]*?```/g, (block) => block.replace(/```/g, ' '))
      .replace(/[#*_`~>|[\]()]/g, ' '),
  ).trim()
  if (!stripped) return 0

  // Count CJK characters individually and non-CJK tokens by whitespace/punctuation boundaries
  const cjkMatches = stripped.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []
  const withoutCjk = stripped.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
  const latinWords = withoutCjk
    .split(/\s+/)
    .map((w) => w.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ''))
    .filter((w) => w.length > 0)

  return cjkMatches.length + latinWords.length
}

export function inferPageKind(page: PseoPageEntry): PseoPageKind {
  if (page.kind) return page.kind
  const normalizedPath = page.path.trim().toLowerCase()
  if (normalizedPath.startsWith('/alternatives/') || normalizedPath === '/alternatives') {
    return 'alternative'
  }
  if (normalizedPath.startsWith('/vs/') || normalizedPath.includes('-vs-')) {
    return 'comparison'
  }
  if (normalizedPath.startsWith('/tools/') || normalizedPath.startsWith('/tool/')) {
    return 'tool'
  }
  if (normalizedPath.startsWith('/templates/') || normalizedPath.startsWith('/template/')) {
    return 'template'
  }
  if (normalizedPath.startsWith('/guides/') || normalizedPath.startsWith('/guide/')) {
    return 'guide'
  }
  return 'landing'
}

export function resolveFullPageTitle(
  page: PseoPageEntry,
  brandSuffix?: string,
): string {
  const base = page.title.trim()
  if (!brandSuffix || page.includeBrandSuffix === false) {
    return base
  }
  if (base.endsWith(brandSuffix)) {
    return base
  }
  return `${base}${brandSuffix}`
}

export function collectPageProseText(page: PseoPageEntry): string {
  const parts: string[] = []
  if (page.h1) parts.push(page.h1)
  if (page.body) parts.push(page.body)
  if (Array.isArray(page.sections)) {
    for (const sec of page.sections) {
      if (sec.heading) parts.push(sec.heading)
      if (sec.content) parts.push(sec.content)
    }
  }
  if (Array.isArray(page.comparisonRows)) {
    for (const row of page.comparisonRows) {
      parts.push(row.feature, row.ours, row.competitor)
    }
  }
  if (Array.isArray(page.faqs)) {
    for (const faq of page.faqs) {
      parts.push(faq.question, faq.answer)
    }
  }
  if (parts.length === 0 && page.renderedHtml) {
    parts.push(page.renderedHtml)
  }
  return parts.join('\n\n')
}

export function extractFaqDetailsFromHtml(html: string): FaqItem[] {
  const visibleHtml = html.replace(/<script[\s\S]*?<\/script>/gi, '')
  const items: FaqItem[] = []
  const detailsRegex =
    /<details\b[^>]*>[\s\S]*?<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi
  let match: RegExpExecArray | null
  while ((match = detailsRegex.exec(visibleHtml)) !== null) {
    const question = stripTagsAndNormalize(match[1] ?? '')
    const answer = stripTagsAndNormalize(match[2] ?? '')
    if (question || answer) {
      items.push({ question, answer })
    }
  }
  return items
}

export function renderFaqDetailsHtml(faqs: readonly FaqItem[]): string {
  if (!faqs || faqs.length === 0) return ''
  return faqs
    .map(
      (faq) =>
        `<details>\n  <summary>${escapeHtml(faq.question.trim())}</summary>\n  <p>${escapeHtml(faq.answer.trim())}</p>\n</details>`,
    )
    .join('\n')
}

function collectJsonLdNodes(value: unknown, out: Record<string, unknown>[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectJsonLdNodes(item, out)
    }
    return
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    out.push(rec)
    if (Array.isArray(rec['@graph'])) {
      collectJsonLdNodes(rec['@graph'], out)
    }
  }
}

function hasType(node: Record<string, unknown>, target: string): boolean {
  const t = node['@type']
  return t === target || (Array.isArray(t) && t.includes(target))
}

function extractFaqJsonLdFromHtml(html: string): {
  faqBlocks: Record<string, unknown>[]
  parseErrors: string[]
} {
  const nodes: Record<string, unknown>[] = []
  const parseErrors: string[] = []
  const regex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed: unknown = JSON.parse((match[1] ?? '').trim())
      collectJsonLdNodes(parsed, nodes)
    } catch (err) {
      parseErrors.push(err instanceof Error ? err.message : String(err))
    }
  }
  return {
    faqBlocks: nodes.filter((node) => hasType(node, 'FAQPage')),
    parseErrors,
  }
}

function extractFaqItemsFromJsonLd(faqBlock: Record<string, unknown>): FaqItem[] | null {
  if (!Array.isArray(faqBlock.mainEntity)) return null
  return faqBlock.mainEntity.map((entry: unknown) => {
    const rec = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
    const accepted =
      rec.acceptedAnswer && typeof rec.acceptedAnswer === 'object'
        ? (rec.acceptedAnswer as Record<string, unknown>)
        : undefined
    return {
      question: normalizeWhitespace(String(rec.name ?? '')),
      answer: normalizeWhitespace(String(accepted?.text ?? '')),
    }
  })
}

function compareFaqLists(
  leftLabel: string,
  left: readonly FaqItem[],
  rightLabel: string,
  right: readonly FaqItem[],
): string | null {
  const normLeft = left.map((item) => ({
    question: normalizeWhitespace(item.question),
    answer: normalizeWhitespace(item.answer),
  }))
  const normRight = right.map((item) => ({
    question: normalizeWhitespace(item.question),
    answer: normalizeWhitespace(item.answer),
  }))

  if (normLeft.length !== normRight.length) {
    return `${leftLabel} count (${normLeft.length}) does not match ${rightLabel} count (${normRight.length})`
  }
  for (let i = 0; i < normLeft.length; i++) {
    if (
      normLeft[i]!.question !== normRight[i]!.question ||
      normLeft[i]!.answer !== normRight[i]!.answer
    ) {
      return `FAQ #${i + 1} drift between ${leftLabel} and ${rightLabel}: expected Q="${normLeft[i]!.question}" A="${normLeft[i]!.answer}" vs Q="${normRight[i]!.question}" A="${normRight[i]!.answer}"`
    }
  }
  return null
}

function hasUndefinedLeak(text: string): boolean {
  return /\bundefined\b/.test(text) || text.includes('[object Object]')
}

/**
 * Validates a Programmatic SEO & GEO manifest against strict anti-thin-content and anti-drift gates:
 * - Valid site base URL & unique normalized page paths
 * - Minimum word count floor per page kind (`/alternatives/*` & comparisons >= 300, tools >= 200 by default)
 * - Unique `<title>` across all pages AND HTML-entity-decoded length <= 60 chars
 * - Unique meta `<description>` across all pages within length budget
 * - 100% exact text parity between FAQ `<details>` DOM blocks and `FAQPage` JSON-LD
 * - Zero literal `undefined` / `[object Object]` template leaks
 */
export function validatePseoManifest(manifest: PseoManifest): PseoValidationReport {
  const issues: PseoValidationIssue[] = []
  const pagesWithErrors = new Set<string>()

  const pushIssue = (issue: PseoValidationIssue) => {
    issues.push(issue)
    if (issue.severity === 'error' && issue.path) {
      pagesWithErrors.add(issue.path)
    }
  }

  // 1. Validate site config
  let validBaseUrl = false
  try {
    const parsed = new URL(manifest?.site?.baseUrl ?? '')
    validBaseUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    validBaseUrl = false
  }
  if (!validBaseUrl) {
    pushIssue({
      code: 'INVALID_SITE_URL',
      severity: 'error',
      message: `site.baseUrl must be a valid http(s):// URL, got "${manifest?.site?.baseUrl ?? ''}"`,
    })
  }

  const pages = Array.isArray(manifest?.pages) ? manifest.pages : []
  if (pages.length === 0) {
    pushIssue({
      code: 'EMPTY_MANIFEST',
      severity: 'error',
      message: 'pSEO manifest must contain at least one page entry',
    })
    return {
      ok: false,
      summary: {
        totalPages: 0,
        validPages: 0,
        errorCount: issues.filter((i) => i.severity === 'error').length,
        warningCount: issues.filter((i) => i.severity === 'warning').length,
      },
      issues,
    }
  }

  const rules = manifest.rules ?? {}
  const maxTitleLength = rules.maxTitleLength ?? 60
  const minDescriptionLength = rules.minDescriptionLength ?? 40
  const maxDescriptionLength = rules.maxDescriptionLength ?? 165
  const minWordsDefault = rules.minWordsDefault ?? 180
  const requireFaqForComparisons = rules.requireFaqForComparisons !== false

  const seenPaths = new Map<string, number>()
  const seenTitles = new Map<string, string>()
  const seenDescriptions = new Map<string, string>()

  for (let idx = 0; idx < pages.length; idx++) {
    const page = pages[idx]!
    const rawPath = typeof page.path === 'string' ? page.path.trim() : ''
    const pageKey = rawPath || `pages[${idx}]`

    // Path checks
    if (!rawPath || !rawPath.startsWith('/') || rawPath.startsWith('//') || /\s/.test(rawPath)) {
      pushIssue({
        code: 'INVALID_PAGE_PATH',
        severity: 'error',
        path: pageKey,
        message: `Page path "${rawPath}" must start with "/" and contain no whitespace`,
      })
    } else {
      const normalizedPath = rawPath === '/' ? '/' : rawPath.replace(/\/+$/, '')
      if (hasUndefinedLeak(normalizedPath)) {
        pushIssue({
          code: 'UNDEFINED_LEAK',
          severity: 'error',
          path: pageKey,
          message: `Page path "${normalizedPath}" contains literal "undefined"`,
        })
      }
      if (seenPaths.has(normalizedPath)) {
        pushIssue({
          code: 'DUPLICATE_PAGE_PATH',
          severity: 'error',
          path: normalizedPath,
          message: `Duplicate page path "${normalizedPath}" (already declared at index ${seenPaths.get(normalizedPath)})`,
        })
      } else {
        seenPaths.set(normalizedPath, idx)
      }
    }

    // Title checks (HTML-entity aware <= 60 chars + uniqueness)
    const rawTitle = typeof page.title === 'string' ? page.title.trim() : ''
    if (!rawTitle) {
      pushIssue({
        code: 'TITLE_MISSING',
        severity: 'error',
        path: pageKey,
        message: `Page "${pageKey}" is missing a non-empty title`,
      })
    } else {
      const fullTitle = resolveFullPageTitle(page, manifest.site.brandSuffix)
      const decodedTitle = normalizeWhitespace(fullTitle)
      if (hasUndefinedLeak(decodedTitle)) {
        pushIssue({
          code: 'UNDEFINED_LEAK',
          severity: 'error',
          path: pageKey,
          message: `Title on "${pageKey}" contains literal "undefined" or "[object Object]"`,
        })
      }
      if (decodedTitle.length > maxTitleLength) {
        pushIssue({
          code: 'TITLE_TOO_LONG',
          severity: 'error',
          path: pageKey,
          message: `Decoded title length (${decodedTitle.length}) exceeds ${maxTitleLength}-char budget on "${pageKey}": "${decodedTitle}"`,
          details: { decodedLength: decodedTitle.length, maxTitleLength, decodedTitle },
        })
      }
      const titleDedupKey = decodedTitle.toLowerCase()
      const prevTitlePath = seenTitles.get(titleDedupKey)
      if (prevTitlePath) {
        pushIssue({
          code: 'DUPLICATE_TITLE',
          severity: 'error',
          path: pageKey,
          message: `Duplicate title "${decodedTitle}" shared by "${prevTitlePath}" and "${pageKey}"`,
          details: { duplicateOf: prevTitlePath, title: decodedTitle },
        })
      } else {
        seenTitles.set(titleDedupKey, pageKey)
      }
    }

    // Meta description checks (unique + length budget)
    const rawDesc = typeof page.description === 'string' ? page.description.trim() : ''
    if (!rawDesc) {
      pushIssue({
        code: 'DESCRIPTION_MISSING',
        severity: 'error',
        path: pageKey,
        message: `Page "${pageKey}" is missing a meta description`,
      })
    } else {
      const decodedDesc = normalizeWhitespace(rawDesc)
      if (hasUndefinedLeak(decodedDesc)) {
        pushIssue({
          code: 'UNDEFINED_LEAK',
          severity: 'error',
          path: pageKey,
          message: `Meta description on "${pageKey}" contains literal "undefined" or "[object Object]"`,
        })
      }
      if (decodedDesc.length < minDescriptionLength || decodedDesc.length > maxDescriptionLength) {
        pushIssue({
          code: 'DESCRIPTION_LENGTH',
          severity: 'warning',
          path: pageKey,
          message: `Meta description length (${decodedDesc.length}) on "${pageKey}" is outside recommended [${minDescriptionLength}, ${maxDescriptionLength}] range`,
          details: { length: decodedDesc.length, minDescriptionLength, maxDescriptionLength },
        })
      }
      const descKey = decodedDesc.toLowerCase()
      const prevDescPath = seenDescriptions.get(descKey)
      if (prevDescPath) {
        pushIssue({
          code: 'DUPLICATE_DESCRIPTION',
          severity: 'error',
          path: pageKey,
          message: `Duplicate meta description shared by "${prevDescPath}" and "${pageKey}"`,
          details: { duplicateOf: prevDescPath },
        })
      } else {
        seenDescriptions.set(descKey, pageKey)
      }
    }

    // Word count floor (anti-thin-content gate)
    const kind = inferPageKind(page)
    const minWords =
      page.minWords ??
      rules.minWordsByKind?.[kind] ??
      DEFAULT_MIN_WORDS_BY_KIND[kind] ??
      minWordsDefault
    const prose = collectPageProseText(page)
    if (hasUndefinedLeak(prose)) {
      pushIssue({
        code: 'UNDEFINED_LEAK',
        severity: 'error',
        path: pageKey,
        message: `Page body/sections on "${pageKey}" contain literal "undefined" or "[object Object]"`,
      })
    }
    const wordCount = countContentWords(prose)
    if (wordCount < minWords) {
      pushIssue({
        code: 'THIN_CONTENT',
        severity: 'error',
        path: pageKey,
        message: `Page "${pageKey}" (${kind}) has ${wordCount} words, below minimum ${minWords}-word floor`,
        details: { kind, wordCount, minWords },
      })
    }

    // FAQ <details> <-> FAQPage JSON-LD 100% exact text parity check
    const manifestFaqs = Array.isArray(page.faqs) ? page.faqs : []
    for (let fIdx = 0; fIdx < manifestFaqs.length; fIdx++) {
      const faq = manifestFaqs[fIdx]!
      const q = normalizeWhitespace(faq.question ?? '')
      const a = normalizeWhitespace(faq.answer ?? '')
      if (!q || !a) {
        pushIssue({
          code: 'FAQ_INVALID_ITEM',
          severity: 'error',
          path: pageKey,
          message: `FAQ item #${fIdx + 1} on "${pageKey}" must have non-empty question and answer`,
        })
      }
      if (hasUndefinedLeak(q) || hasUndefinedLeak(a)) {
        pushIssue({
          code: 'UNDEFINED_LEAK',
          severity: 'error',
          path: pageKey,
          message: `FAQ item #${fIdx + 1} on "${pageKey}" contains literal "undefined"`,
        })
      }
    }

    const detailsSourceHtml = page.faqDetailsHtml ?? page.renderedHtml
    const extractedDetailsFaqs = detailsSourceHtml ? extractFaqDetailsFromHtml(detailsSourceHtml) : null

    let jsonLdFaqItems: FaqItem[] | null = null
    if (page.faqJsonLd) {
      const parsed = extractFaqItemsFromJsonLd(page.faqJsonLd)
      if (!parsed) {
        pushIssue({
          code: 'MALFORMED_JSONLD',
          severity: 'error',
          path: pageKey,
          message: `Explicit faqJsonLd on "${pageKey}" is missing a valid mainEntity array`,
        })
      } else {
        jsonLdFaqItems = parsed
      }
    } else if (page.renderedHtml) {
      const { faqBlocks, parseErrors } = extractFaqJsonLdFromHtml(page.renderedHtml)
      for (const err of parseErrors) {
        pushIssue({
          code: 'MALFORMED_JSONLD',
          severity: 'error',
          path: pageKey,
          message: `Malformed application/ld+json script on "${pageKey}": ${err}`,
        })
      }
      if (faqBlocks.length > 0) {
        jsonLdFaqItems = extractFaqItemsFromJsonLd(faqBlocks[0]!)
      }
    }

    if (
      requireFaqForComparisons &&
      (kind === 'alternative' || kind === 'comparison') &&
      manifestFaqs.length === 0 &&
      (!extractedDetailsFaqs || extractedDetailsFaqs.length === 0)
    ) {
      pushIssue({
        code: 'FAQ_MISSING',
        severity: 'error',
        path: pageKey,
        message: `Comparison/alternative page "${pageKey}" requires at least one FAQ item`,
      })
    }

    if (extractedDetailsFaqs !== null && jsonLdFaqItems !== null) {
      const mismatch = compareFaqLists(
        '<details> HTML',
        extractedDetailsFaqs,
        'FAQPage JSON-LD',
        jsonLdFaqItems,
      )
      if (mismatch) {
        pushIssue({
          code: 'FAQ_DETAILS_JSONLD_MISMATCH',
          severity: 'error',
          path: pageKey,
          message: `FAQ parity failure on "${pageKey}": ${mismatch}`,
        })
      }
    } else if (
      extractedDetailsFaqs !== null &&
      extractedDetailsFaqs.length > 0 &&
      page.renderedHtml &&
      jsonLdFaqItems === null
    ) {
      pushIssue({
        code: 'FAQ_DETAILS_JSONLD_MISMATCH',
        severity: 'error',
        path: pageKey,
        message: `Rendered HTML on "${pageKey}" has ${extractedDetailsFaqs.length} <details> FAQ items but no FAQPage JSON-LD block`,
      })
    } else if (
      jsonLdFaqItems !== null &&
      jsonLdFaqItems.length > 0 &&
      detailsSourceHtml &&
      (extractedDetailsFaqs === null || extractedDetailsFaqs.length === 0)
    ) {
      pushIssue({
        code: 'FAQ_DETAILS_JSONLD_MISMATCH',
        severity: 'error',
        path: pageKey,
        message: `Page "${pageKey}" has FAQPage JSON-LD with ${jsonLdFaqItems.length} items but no matching <details> FAQ markup`,
      })
    }

    // If both manifest `faqs` AND `faqDetailsHtml` / `renderedHtml` `<details>` are supplied, ensure exact match
    if (manifestFaqs.length > 0 && extractedDetailsFaqs !== null) {
      const mismatch = compareFaqLists(
        'manifest faqs',
        manifestFaqs,
        '<details> HTML',
        extractedDetailsFaqs,
      )
      if (mismatch) {
        pushIssue({
          code: 'FAQ_DETAILS_JSONLD_MISMATCH',
          severity: 'error',
          path: pageKey,
          message: `FAQ parity failure on "${pageKey}": ${mismatch}`,
        })
      }
    }

    // If both manifest `faqs` AND `faqJsonLd` are supplied, ensure exact match
    if (manifestFaqs.length > 0 && jsonLdFaqItems !== null) {
      const mismatch = compareFaqLists(
        'manifest faqs',
        manifestFaqs,
        'FAQPage JSON-LD',
        jsonLdFaqItems,
      )
      if (mismatch) {
        pushIssue({
          code: 'FAQ_DETAILS_JSONLD_MISMATCH',
          severity: 'error',
          path: pageKey,
          message: `FAQ parity failure on "${pageKey}": ${mismatch}`,
        })
      }
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length
  const warningCount = issues.filter((i) => i.severity === 'warning').length

  return {
    ok: errorCount === 0,
    summary: {
      totalPages: pages.length,
      validPages: Math.max(0, pages.length - pagesWithErrors.size),
      errorCount,
      warningCount,
    },
    issues,
  }
}
