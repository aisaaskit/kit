import { cancelResponseQuietly, createTimedAbort, readTruncatedText } from '../_internal.js'
import { generateOperationId, type FetchLike } from '../types.js'
import { assertSafePublicUrl, extractHtmlPage } from '../web.js'

export type SiteAuditIssueSeverity = 'error' | 'warning' | 'info'
export type SiteAuditIssueCategory =
  | 'schema'
  | 'rich_results'
  | 'llms_txt'
  | 'robots'
  | 'sitemap'
  | 'hreflang'
  | 'meta'

export interface SiteAuditIssue {
  id: string
  severity: SiteAuditIssueSeverity
  category: SiteAuditIssueCategory
  entity_type?: string
  field?: string
  message: string
  fix: string
}

export interface SchemaEntitySummary {
  type: string
  id?: string
  block_index: number
  rich_result_supported: boolean
  rich_result_eligible: boolean
  required_present: string[]
  required_missing: string[]
  recommended_missing: string[]
  raw: Record<string, unknown>
}

export interface LlmsTxtAudit {
  checked: boolean
  url?: string
  found: boolean
  http_status?: number
  score: number
  word_count: number
  estimated_tokens: number
  has_h1: boolean
  has_blockquote: boolean
  section_count: number
  link_count: number
  issues: SiteAuditIssue[]
  excerpt?: string
}

export interface AiCrawlerAccess {
  bot: string
  owner: string
  status: 'allowed' | 'blocked' | 'unspecified'
  matched_rule?: string
}

export interface RobotsTxtAudit {
  checked: boolean
  url?: string
  found: boolean
  http_status?: number
  sitemaps: string[]
  ai_crawlers: AiCrawlerAccess[]
  allowed_ai_count: number
  blocked_ai_count: number
  issues: SiteAuditIssue[]
}

export interface SitemapAudit {
  checked: boolean
  url?: string
  found: boolean
  http_status?: number
  kind: 'urlset' | 'sitemapindex' | 'missing' | 'invalid'
  score: number
  url_count: number
  has_image_namespace: boolean
  has_lastmod_count: number
  duplicate_count: number
  non_https_count: number
  sample_urls: string[]
  issues: SiteAuditIssue[]
}

export interface HreflangEntry {
  hreflang: string
  href: string
  valid_code: boolean
  reciprocal_checked: boolean
  reciprocal_status?: number
  reciprocal_ok?: boolean
}

export interface HreflangAudit {
  checked: boolean
  score: number
  entries: HreflangEntry[]
  has_x_default: boolean
  has_self_reference: boolean
  invalid_codes: string[]
  duplicate_codes: string[]
  issues: SiteAuditIssue[]
}

export interface MissingDomFact {
  entity_type: string
  field: string
  reason: string
  action_required: string
}

export interface GroundedRepairResult {
  grounded: true
  jsonld_patch: Record<string, unknown>
  jsonld_script_tag: string
  llms_txt_draft: string
  missing_dom_facts: MissingDomFact[]
  verified_dom_sources: string[]
}

export interface OpenGraphSummary {
  title?: string
  description?: string
  image?: string
  canonical?: string
  twitter_card?: string
  h1_count: number
  title_length: number
}

export interface SchemaGeoAuditResult {
  operation_id: string
  input_kind: 'url' | 'html' | 'jsonld' | 'text'
  target_url?: string
  score: number
  schema_score: number
  geo_score: number
  summary: string
  word_count: number
  recommendations: string[]
  entities: SchemaEntitySummary[]
  rich_results_eligible: string[]
  issues: SiteAuditIssue[]
  open_graph: OpenGraphSummary
  llms_txt: LlmsTxtAudit
  robots_txt: RobotsTxtAudit
  sitemap_xml: SitemapAudit
  hreflang: HreflangAudit
  grounded_repair: GroundedRepairResult
  generated_at: string
}

export interface SafeFetchTextOptions {
  fetchImpl?: FetchLike
  timeoutMs?: number
  maxBytes?: number
  maxRedirects?: number
  userAgent?: string
  accept?: string
  signal?: AbortSignal
}

export interface SafeFetchTextResult {
  ok: boolean
  status: number
  finalUrl: string
  contentType: string
  text: string
}

export interface VerifiedDomFacts {
  url?: string
  title?: string
  description?: string
  canonical?: string
  ogImage?: string
  lang?: string
  headings: Array<{ level: number; text: string }>
  links: Array<{ href: string; text: string }>
  existingEntities: SchemaEntitySummary[]
}

export interface AuditUrlSchemaGeoOptions {
  operationId?: string
  mode?: 'quick' | 'detailed'
  includeGeoProbes?: boolean
  fetchImpl?: FetchLike
  userAgent?: string
  signal?: AbortSignal
}

interface RichResultRule {
  canonicalType: string
  aliases?: string[]
  required: string[]
  recommended: string[]
  nestedCheck?: (entity: Record<string, unknown>) => SiteAuditIssue[]
}

const DEFAULT_USER_AGENT = 'AISaaS-SiteAudit/1.0 (+https://aisaaskit.dev)'

export const AI_CRAWLERS: ReadonlyArray<{ bot: string; owner: string }> = [
  { bot: 'GPTBot', owner: 'OpenAI Training' },
  { bot: 'OAI-SearchBot', owner: 'OpenAI Search / ChatGPT' },
  { bot: 'ClaudeBot', owner: 'Anthropic Claude' },
  { bot: 'PerplexityBot', owner: 'Perplexity AI' },
  { bot: 'Google-Extended', owner: 'Google Gemini / Vertex' },
  { bot: 'CCBot', owner: 'Common Crawl' },
]

const RICH_RESULT_RULES: readonly RichResultRule[] = [
  {
    canonicalType: 'Article',
    aliases: ['BlogPosting', 'NewsArticle', 'TechArticle'],
    required: ['headline', 'author', 'datePublished'],
    recommended: ['image', 'publisher', 'dateModified', 'mainEntityOfPage', 'description'],
  },
  {
    canonicalType: 'FAQPage',
    required: ['mainEntity'],
    recommended: ['name', 'url'],
    nestedCheck: (entity) => {
      const issues: SiteAuditIssue[] = []
      const items = asArray(entity.mainEntity)
      if (items.length === 0) {
        issues.push({
          id: 'faq-empty-main-entity',
          severity: 'error',
          category: 'rich_results',
          entity_type: 'FAQPage',
          field: 'mainEntity',
          message: 'FAQPage mainEntity array is empty.',
          fix: 'Add at least one Question object with name and acceptedAnswer.text matching visible page FAQ text.',
        })
        return issues
      }
      items.forEach((rawItem, idx) => {
        const item = asRecord(rawItem)
        if (!item) return
        const qName = nonEmptyString(item.name)
        const answer = asRecord(item.acceptedAnswer)
        const aText = answer ? nonEmptyString(answer.text) : null
        if (!qName) {
          issues.push({
            id: `faq-q-${idx}-missing-name`,
            severity: 'error',
            category: 'rich_results',
            entity_type: 'FAQPage',
            field: `mainEntity[${idx}].name`,
            message: `FAQ Question #${idx + 1} is missing "name".`,
            fix: 'Set Question.name to the exact visible question heading.',
          })
        }
        if (!aText) {
          issues.push({
            id: `faq-q-${idx}-missing-answer`,
            severity: 'error',
            category: 'rich_results',
            entity_type: 'FAQPage',
            field: `mainEntity[${idx}].acceptedAnswer.text`,
            message: `FAQ Question #${idx + 1} is missing "acceptedAnswer.text".`,
            fix: 'Provide an Answer object with non-empty "text" matching the visible answer.',
          })
        }
      })
      return issues
    },
  },
  {
    canonicalType: 'Product',
    required: ['name', 'offers'],
    recommended: ['image', 'description', 'brand', 'sku', 'aggregateRating', 'review'],
    nestedCheck: (entity) => {
      const issues: SiteAuditIssue[] = []
      const offers = asArray(entity.offers)
      if (offers.length === 0) return issues
      offers.forEach((rawOffer, idx) => {
        const offer = asRecord(rawOffer)
        if (!offer) return
        if (offer.price === undefined && offer.lowPrice === undefined) {
          issues.push({
            id: `product-offer-${idx}-price`,
            severity: 'error',
            category: 'rich_results',
            entity_type: 'Product',
            field: `offers[${idx}].price`,
            message: `Product offer #${idx + 1} is missing "price" (or "lowPrice").`,
            fix: 'Populate offers.price using the exact visible price displayed on the page.',
          })
        }
        if (!nonEmptyString(offer.priceCurrency)) {
          issues.push({
            id: `product-offer-${idx}-currency`,
            severity: 'error',
            category: 'rich_results',
            entity_type: 'Product',
            field: `offers[${idx}].priceCurrency`,
            message: `Product offer #${idx + 1} is missing ISO-4217 "priceCurrency" (e.g. "USD").`,
            fix: 'Add priceCurrency matching the currency shown on the storefront.',
          })
        }
        if (!nonEmptyString(offer.availability)) {
          issues.push({
            id: `product-offer-${idx}-availability`,
            severity: 'warning',
            category: 'rich_results',
            entity_type: 'Product',
            field: `offers[${idx}].availability`,
            message: `Product offer #${idx + 1} is missing "availability".`,
            fix: 'Set availability to https://schema.org/InStock (or actual stock state).',
          })
        }
      })
      return issues
    },
  },
  {
    canonicalType: 'SoftwareApplication',
    required: ['name', 'applicationCategory', 'offers'],
    recommended: ['operatingSystem', 'url', 'description', 'aggregateRating'],
  },
  {
    canonicalType: 'WebApplication',
    required: ['name', 'url', 'applicationCategory'],
    recommended: ['operatingSystem', 'offers', 'description', 'browserRequirements'],
  },
  {
    canonicalType: 'Organization',
    required: ['name', 'url'],
    recommended: ['logo', 'sameAs', 'contactPoint', 'description'],
  },
  {
    canonicalType: 'BreadcrumbList',
    required: ['itemListElement'],
    recommended: [],
    nestedCheck: (entity) => {
      const issues: SiteAuditIssue[] = []
      const items = asArray(entity.itemListElement)
      if (items.length === 0) {
        issues.push({
          id: 'breadcrumb-empty',
          severity: 'error',
          category: 'rich_results',
          entity_type: 'BreadcrumbList',
          field: 'itemListElement',
          message: 'BreadcrumbList has an empty itemListElement array.',
          fix: 'Add ordered ListItem objects with position (1, 2, ...), name, and item URL.',
        })
      } else {
        items.forEach((rawItem, idx) => {
          const item = asRecord(rawItem)
          if (!item) return
          if (typeof item.position !== 'number' && !nonEmptyString(item.position)) {
            issues.push({
              id: `breadcrumb-${idx}-position`,
              severity: 'error',
              category: 'rich_results',
              entity_type: 'BreadcrumbList',
              field: `itemListElement[${idx}].position`,
              message: `Breadcrumb item #${idx + 1} is missing integer "position".`,
              fix: `Set position to ${idx + 1}.`,
            })
          }
          if (!nonEmptyString(item.name)) {
            issues.push({
              id: `breadcrumb-${idx}-name`,
              severity: 'error',
              category: 'rich_results',
              entity_type: 'BreadcrumbList',
              field: `itemListElement[${idx}].name`,
              message: `Breadcrumb item #${idx + 1} is missing "name".`,
              fix: 'Provide the human-readable breadcrumb label in "name".',
            })
          }
        })
      }
      return issues
    },
  },
  {
    canonicalType: 'LocalBusiness',
    aliases: ['Restaurant', 'Store', 'MedicalBusiness', 'LegalService'],
    required: ['name', 'address'],
    recommended: ['telephone', 'url', 'openingHoursSpecification', 'geo', 'image'],
  },
  {
    canonicalType: 'HowTo',
    required: ['name', 'step'],
    recommended: ['description', 'totalTime', 'image', 'supply', 'tool'],
    nestedCheck: (entity) => {
      const issues: SiteAuditIssue[] = []
      const steps = asArray(entity.step)
      if (steps.length === 0) {
        issues.push({
          id: 'howto-empty-steps',
          severity: 'error',
          category: 'rich_results',
          entity_type: 'HowTo',
          field: 'step',
          message: 'HowTo schema has no steps.',
          fix: 'Include an ordered array of HowToStep objects with text.',
        })
      }
      return issues
    },
  },
]

const BCP47_RE = /^(?:x-default|[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?)$/i

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (value === undefined || value === null) return []
  return [value]
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return null
}

function hasFieldValue(entity: Record<string, unknown>, field: string): boolean {
  const val = entity[field]
  if (val === undefined || val === null) return false
  if (typeof val === 'string') return val.trim().length > 0
  if (Array.isArray(val)) return val.length > 0
  if (typeof val === 'object') return Object.keys(val as Record<string, unknown>).length > 0
  return true
}

function findRichResultRule(typeName: string): RichResultRule | undefined {
  const clean = typeName.replace(/^https?:\/\/schema\.org\//i, '').trim()
  return RICH_RESULT_RULES.find(
    (r) =>
      r.canonicalType.toLowerCase() === clean.toLowerCase() ||
      (r.aliases ?? []).some((a) => a.toLowerCase() === clean.toLowerCase()),
  )
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)))
}

/**
 * SSRF-guarded text fetcher using `redirect: 'manual'` (Cloudflare Workers compatible)
 * with hop-by-hop public URL validation and bounded byte reading.
 */
export async function safeFetchText(
  rawUrl: string,
  opts: SafeFetchTextOptions = {},
): Promise<SafeFetchTextResult> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? 8000
  const maxBytes = opts.maxBytes ?? 1_500_000
  const maxRedirects = opts.maxRedirects ?? 3
  let currentUrl = assertSafePublicUrl(rawUrl).toString()
  const deadlineMs = Date.now() + timeoutMs

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remainingMs = deadlineMs - Date.now()
    if (remainingMs <= 0) {
      throw new Error(`Request timed out after ${timeoutMs}ms`)
    }
    const timed = createTimedAbort(remainingMs, opts.signal)
    try {
      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: timed.signal,
        headers: {
          'User-Agent': opts.userAgent ?? DEFAULT_USER_AGENT,
          Accept: opts.accept ?? 'text/html,application/xml,text/plain;q=0.9,*/*;q=0.8',
        },
      })

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        const contentType = res.headers.get('content-type') ?? ''
        await cancelResponseQuietly(res)
        if (!location) {
          return {
            ok: false,
            status: res.status,
            finalUrl: currentUrl,
            contentType,
            text: '',
          }
        }
        if (hop >= maxRedirects) {
          throw new Error(`Too many redirects while fetching ${rawUrl}`)
        }
        const nextUrl = new URL(location, currentUrl)
        currentUrl = assertSafePublicUrl(nextUrl).toString()
        continue
      }

      const text = await readTruncatedText(res, maxBytes, timed.signal)
      return {
        ok: res.ok,
        status: res.status,
        finalUrl: currentUrl,
        contentType: res.headers.get('content-type') ?? '',
        text,
      }
    } catch (err) {
      if (timed.isTimedOut()) {
        throw new Error(`Request timed out after ${timeoutMs}ms`)
      }
      throw err
    } finally {
      timed.cleanup()
    }
  }

  throw new Error(`Too many redirects while fetching ${rawUrl}`)
}

export function extractRawJsonLdScriptBlocks(html: string): string[] {
  const withoutComments = String(html ?? '').replace(/<!--[\s\S]*?-->/g, ' ')
  const blocks: string[] = []
  const re =
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json(?:;[^"']*)?["'][^>]*>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(withoutComments)) !== null) {
    const body = (match[1] ?? '').trim()
    if (body) blocks.push(body)
  }
  return blocks
}

function collectEntitiesFromNode(
  node: unknown,
  blockIndex: number,
  out: Array<{ entity: Record<string, unknown>; blockIndex: number }>,
  inheritedContext?: unknown,
): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectEntitiesFromNode(item, blockIndex, out, inheritedContext)
    }
    return
  }
  const obj = asRecord(node)
  if (!obj) return

  const ctx = obj['@context'] ?? inheritedContext
  if (Array.isArray(obj['@graph'])) {
    for (const item of obj['@graph']) {
      collectEntitiesFromNode(item, blockIndex, out, ctx)
    }
  }
  if (obj['@type']) {
    out.push({
      entity: ctx && !obj['@context'] ? { '@context': ctx, ...obj } : obj,
      blockIndex,
    })
  }
  for (const key of ['publisher', 'mainEntityOfPage', 'breadcrumb']) {
    const nested = asRecord(obj[key])
    if (nested && nested['@type']) {
      const nestedType = String(
        Array.isArray(nested['@type']) ? nested['@type'][0] : nested['@type'],
      )
      if (findRichResultRule(nestedType)) {
        out.push({
          entity: ctx && !nested['@context'] ? { '@context': ctx, ...nested } : nested,
          blockIndex,
        })
      }
    }
  }
}

export function validateJsonLdBlocks(rawBlocks: readonly string[]): {
  entities: SchemaEntitySummary[]
  issues: SiteAuditIssue[]
  richResultsEligible: string[]
  schemaScore: number
} {
  const entities: SchemaEntitySummary[] = []
  const issues: SiteAuditIssue[] = []
  const eligibleSet = new Set<string>()

  if (rawBlocks.length === 0) {
    issues.push({
      id: 'schema-missing-jsonld',
      severity: 'error',
      category: 'schema',
      message: 'No <script type="application/ld+json"> structured data blocks were found.',
      fix: 'Embed a grounded Schema.org JSON-LD script block (e.g. WebApplication, Organization, Article, Product, or FAQPage) in the SSR HTML.',
    })
    return { entities, issues, richResultsEligible: [], schemaScore: 20 }
  }

  let syntaxErrors = 0
  let missingContextCount = 0

  rawBlocks.forEach((raw, blockIdx) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      syntaxErrors += 1
      issues.push({
        id: `jsonld-syntax-error-${blockIdx}`,
        severity: 'error',
        category: 'schema',
        message: `JSON-LD block #${blockIdx + 1} has invalid JSON syntax: ${err instanceof Error ? err.message : 'Parse error'}.`,
        fix: 'Fix trailing commas, unescaped quotes, or truncated braces in the JSON-LD script block.',
      })
      return
    }

    const rootObj = asRecord(parsed)
    if (rootObj) {
      const ctx = rootObj['@context']
      const ctxStr = typeof ctx === 'string' ? ctx : JSON.stringify(ctx ?? '')
      if (!ctxStr.toLowerCase().includes('schema.org')) {
        missingContextCount += 1
        issues.push({
          id: `jsonld-context-missing-${blockIdx}`,
          severity: 'error',
          category: 'schema',
          field: '@context',
          message: `JSON-LD block #${blockIdx + 1} is missing "@context": "https://schema.org".`,
          fix: 'Set "@context": "https://schema.org" at the root of the JSON-LD object.',
        })
      }
    }

    const collected: Array<{ entity: Record<string, unknown>; blockIndex: number }> = []
    collectEntitiesFromNode(parsed, blockIdx, collected)

    if (collected.length === 0) {
      issues.push({
        id: `jsonld-no-type-${blockIdx}`,
        severity: 'error',
        category: 'schema',
        field: '@type',
        message: `JSON-LD block #${blockIdx + 1} contains no entity with an "@type" property.`,
        fix: 'Add a valid Schema.org "@type" such as Organization, Article, Product, FAQPage, or WebApplication.',
      })
      return
    }

    for (const { entity } of collected) {
      const rawTypes = asArray(entity['@type']).map((t) =>
        String(t).replace(/^https?:\/\/schema\.org\//i, '').trim(),
      )
      const primaryType = rawTypes[0] || 'Thing'
      const rule = rawTypes.map(findRichResultRule).find(Boolean)
      const requiredPresent: string[] = []
      const requiredMissing: string[] = []
      const recommendedMissing: string[] = []
      let nestedErrorCount = 0

      if (rule) {
        for (const reqField of rule.required) {
          if (hasFieldValue(entity, reqField)) {
            requiredPresent.push(reqField)
          } else {
            requiredMissing.push(reqField)
            issues.push({
              id: `rich-req-${primaryType.toLowerCase()}-${reqField}-${blockIdx}`,
              severity: 'error',
              category: 'rich_results',
              entity_type: primaryType,
              field: reqField,
              message: `${primaryType} is missing Google Rich Results required field "${reqField}".`,
              fix: `Populate "${reqField}" on ${primaryType} using verified content visible on the page.`,
            })
          }
        }
        for (const recField of rule.recommended) {
          if (!hasFieldValue(entity, recField)) {
            recommendedMissing.push(recField)
            issues.push({
              id: `rich-rec-${primaryType.toLowerCase()}-${recField}-${blockIdx}`,
              severity: 'warning',
              category: 'rich_results',
              entity_type: primaryType,
              field: recField,
              message: `${primaryType} is missing recommended field "${recField}".`,
              fix: `Add "${recField}" if verified on the page to strengthen Rich Results & AI entity linking.`,
            })
          }
        }
        if (rule.nestedCheck) {
          const nestedIssues = rule.nestedCheck(entity)
          nestedErrorCount = nestedIssues.filter((i) => i.severity === 'error').length
          issues.push(...nestedIssues)
        }
      }

      const eligible = Boolean(rule) && requiredMissing.length === 0 && nestedErrorCount === 0
      if (eligible) {
        eligibleSet.add(primaryType)
      }

      entities.push({
        type: primaryType,
        id: nonEmptyString(entity['@id']) ?? undefined,
        block_index: blockIdx,
        rich_result_supported: Boolean(rule),
        rich_result_eligible: eligible,
        required_present: requiredPresent,
        required_missing: requiredMissing,
        recommended_missing: recommendedMissing,
        raw: entity,
      })
    }
  })

  const errorCount = issues.filter((i) => i.severity === 'error').length
  const warningCount = issues.filter((i) => i.severity === 'warning').length
  let score = 95
  if (entities.length === 0) score = 25
  score -= syntaxErrors * 28
  score -= missingContextCount * 15
  score -= Math.max(0, errorCount - syntaxErrors - missingContextCount) * 12
  score -= Math.min(20, warningCount * 3)
  if (eligibleSet.size > 0) score += 5

  return {
    entities,
    issues,
    richResultsEligible: Array.from(eligibleSet),
    schemaScore: clampScore(score),
  }
}

export function validateLlmsTxt(
  content: string | null,
  url?: string,
  httpStatus?: number,
  options: { maxTokens?: number } = {},
): LlmsTxtAudit {
  const maxTokens = options.maxTokens ?? 8000
  const issues: SiteAuditIssue[] = []
  if (!content || !content.trim()) {
    issues.push({
      id: 'llms-missing',
      severity: 'error',
      category: 'llms_txt',
      message: 'No /llms.txt file found or content is empty.',
      fix: 'Publish a concise Markdown /llms.txt at the domain root with an H1 title, > blockquote summary, and ## curated links.',
    })
    return {
      checked: true,
      url,
      found: false,
      http_status: httpStatus,
      score: 0,
      word_count: 0,
      estimated_tokens: 0,
      has_h1: false,
      has_blockquote: false,
      section_count: 0,
      link_count: 0,
      issues,
    }
  }

  const trimmed = content.trim()
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) {
    issues.push({
      id: 'llms-html-fallback',
      severity: 'error',
      category: 'llms_txt',
      message: '/llms.txt returned HTML (likely an SPA fallback) instead of Markdown.',
      fix: 'Serve /llms.txt as static text/markdown or text/plain with HTTP 200 before SPA routing.',
    })
    return {
      checked: true,
      url,
      found: false,
      http_status: httpStatus,
      score: 10,
      word_count: 0,
      estimated_tokens: 0,
      has_h1: false,
      has_blockquote: false,
      section_count: 0,
      link_count: 0,
      issues,
    }
  }

  const lines = trimmed.split(/\r?\n/)
  const hasH1 = lines.some((l) => /^#\s+\S+/.test(l))
  const hasBlockquote = lines.some((l) => /^>\s+\S+/.test(l))
  const sectionCount = lines.filter((l) => /^##\s+\S+/.test(l)).length
  const linkMatches = Array.from(trimmed.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g))
  const linkCount = linkMatches.length
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length
  const estimatedTokens = Math.ceil(trimmed.length / 4)

  let score = 40
  if (hasH1) {
    score += 20
  } else {
    issues.push({
      id: 'llms-no-h1',
      severity: 'error',
      category: 'llms_txt',
      message: '/llms.txt is missing a required top-level `# Brand / Site Name` H1 heading.',
      fix: 'Start /llms.txt with `# Your Site Name` per the llmstxt.org specification.',
    })
  }

  if (hasBlockquote) {
    score += 15
  } else {
    issues.push({
      id: 'llms-no-blockquote',
      severity: 'warning',
      category: 'llms_txt',
      message: '/llms.txt is missing a `> concise summary` blockquote directly below the H1.',
      fix: 'Add a 1-2 sentence `>` blockquote describing what the site offers and who it serves.',
    })
  }

  if (sectionCount >= 2) {
    score += 15
  } else if (sectionCount === 1) {
    score += 8
    issues.push({
      id: 'llms-few-sections',
      severity: 'info',
      category: 'llms_txt',
      message: '/llms.txt has only 1 `##` section.',
      fix: 'Organize links into clear `##` sections such as Docs, Tools, Pricing, and Citation Guidance.',
    })
  } else {
    issues.push({
      id: 'llms-no-sections',
      severity: 'warning',
      category: 'llms_txt',
      message: '/llms.txt has no `##` Markdown sections.',
      fix: 'Add `##` sections grouping canonical public URLs.',
    })
  }

  if (linkCount >= 3) {
    score += 10
  } else {
    issues.push({
      id: 'llms-few-links',
      severity: 'warning',
      category: 'llms_txt',
      message: `/llms.txt contains only ${linkCount} absolute Markdown link(s).`,
      fix: 'Add at least 3 canonical `- [Title](https://...): description` links to key public pages.',
    })
  }

  if (estimatedTokens > maxTokens) {
    score -= 10
    issues.push({
      id: 'llms-too-long',
      severity: 'warning',
      category: 'llms_txt',
      message: `/llms.txt is ~${estimatedTokens} tokens (budget: ${maxTokens}), which is verbose for fast LLM routing.`,
      fix: 'Keep /llms.txt concise (<3,000 tokens) and link out to full docs or /llms-full.txt.',
    })
  }

  return {
    checked: true,
    url,
    found: true,
    http_status: httpStatus,
    score: clampScore(score),
    word_count: wordCount,
    estimated_tokens: estimatedTokens,
    has_h1: hasH1,
    has_blockquote: hasBlockquote,
    section_count: sectionCount,
    link_count: linkCount,
    issues,
    excerpt: trimmed.slice(0, 600),
  }
}

export function auditRobotsTxt(
  content: string | null,
  url?: string,
  httpStatus?: number,
): RobotsTxtAudit {
  const issues: SiteAuditIssue[] = []
  if (!content || !content.trim()) {
    issues.push({
      id: 'robots-missing',
      severity: 'warning',
      category: 'robots',
      message: 'No /robots.txt found.',
      fix: 'Publish /robots.txt with explicit Allow rules for search and AI crawlers plus a Sitemap directive.',
    })
    return {
      checked: true,
      url,
      found: false,
      http_status: httpStatus,
      sitemaps: [],
      ai_crawlers: AI_CRAWLERS.map((c) => ({
        bot: c.bot,
        owner: c.owner,
        status: 'unspecified',
      })),
      allowed_ai_count: 0,
      blocked_ai_count: 0,
      issues,
    }
  }

  const trimmed = content.trim()
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) {
    issues.push({
      id: 'robots-html-fallback',
      severity: 'warning',
      category: 'robots',
      message:
        '/robots.txt returned HTML (likely an SPA fallback) instead of plain text directives.',
      fix: 'Serve /robots.txt as static text/plain with HTTP 200 before SPA routing.',
    })
    return {
      checked: true,
      url,
      found: false,
      http_status: httpStatus,
      sitemaps: [],
      ai_crawlers: AI_CRAWLERS.map((c) => ({
        bot: c.bot,
        owner: c.owner,
        status: 'unspecified',
      })),
      allowed_ai_count: 0,
      blocked_ai_count: 0,
      issues,
    }
  }

  const sitemaps: string[] = []
  const groups: Array<{
    agents: string[]
    rules: Array<{ type: 'allow' | 'disallow'; path: string }>
  }> = []
  let currentGroup: {
    agents: string[]
    rules: Array<{ type: 'allow' | 'disallow'; path: string }>
  } | null = null

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const colon = line.indexOf(':')
    if (colon === -1) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const val = line.slice(colon + 1).trim()
    if (key === 'sitemap' && val) {
      sitemaps.push(val)
    } else if (key === 'user-agent') {
      if (!currentGroup || currentGroup.rules.length > 0) {
        currentGroup = { agents: [val.toLowerCase()], rules: [] }
        groups.push(currentGroup)
      } else {
        currentGroup.agents.push(val.toLowerCase())
      }
    } else if ((key === 'allow' || key === 'disallow') && currentGroup) {
      currentGroup.rules.push({ type: key, path: val })
    }
  }

  const evaluateBot = (
    bot: string,
  ): { status: 'allowed' | 'blocked' | 'unspecified'; matched_rule?: string } => {
    const botLower = bot.toLowerCase()
    const specificGroups = groups.filter((g) => g.agents.includes(botLower))
    const wildcardGroups = groups.filter((g) => g.agents.includes('*'))
    const targetGroups = specificGroups.length > 0 ? specificGroups : wildcardGroups
    if (targetGroups.length === 0) return { status: 'unspecified' }

    let blockedRoot = false
    let allowedRoot = false
    let matchedRule: string | undefined
    for (const g of targetGroups) {
      for (const r of g.rules) {
        if (r.type === 'disallow' && r.path === '/') {
          blockedRoot = true
          matchedRule = `Disallow: ${r.path}`
        } else if (r.type === 'allow' && r.path === '/') {
          allowedRoot = true
          matchedRule = `Allow: ${r.path}`
        } else if (r.type === 'disallow' && r.path === '') {
          allowedRoot = true
          matchedRule = 'Disallow: (empty — allow all)'
        }
      }
    }
    if (allowedRoot) return { status: 'allowed', matched_rule: matchedRule }
    if (blockedRoot) return { status: 'blocked', matched_rule: matchedRule }
    return { status: 'allowed', matched_rule: 'Default allow' }
  }

  const aiCrawlers: AiCrawlerAccess[] = AI_CRAWLERS.map((c) => {
    const evalRes = evaluateBot(c.bot)
    return {
      bot: c.bot,
      owner: c.owner,
      status: evalRes.status,
      matched_rule: evalRes.matched_rule,
    }
  })

  const allowedCount = aiCrawlers.filter((c) => c.status === 'allowed').length
  const blockedCount = aiCrawlers.filter((c) => c.status === 'blocked').length

  if (blockedCount > 0) {
    const blockedNames = aiCrawlers.filter((c) => c.status === 'blocked').map((c) => c.bot)
    issues.push({
      id: 'robots-ai-blocked',
      severity: 'warning',
      category: 'robots',
      message: `${blockedCount} AI search/LLM crawler(s) are blocked in robots.txt: ${blockedNames.join(', ')}.`,
      fix: 'Allow OAI-SearchBot, PerplexityBot, ClaudeBot, and GPTBot on public documentation/tool paths to preserve GEO visibility.',
    })
  }
  if (sitemaps.length === 0) {
    issues.push({
      id: 'robots-no-sitemap',
      severity: 'info',
      category: 'robots',
      message: 'robots.txt does not declare a Sitemap: directive.',
      fix: 'Append `Sitemap: https://yourdomain.com/sitemap.xml` to robots.txt.',
    })
  }

  return {
    checked: true,
    url,
    found: true,
    http_status: httpStatus,
    sitemaps,
    ai_crawlers: aiCrawlers,
    allowed_ai_count: allowedCount,
    blocked_ai_count: blockedCount,
    issues,
  }
}

export function validateSitemapXml(
  xml: string | null,
  url?: string,
  httpStatus?: number,
): SitemapAudit & { all_urls: string[] } {
  const issues: SiteAuditIssue[] = []
  if (!xml || !xml.trim()) {
    issues.push({
      id: 'sitemap-missing',
      severity: 'error',
      category: 'sitemap',
      message: 'No /sitemap.xml found or XML content is empty.',
      fix: 'Publish a valid XML sitemap listing all canonical indexable pages.',
    })
    return {
      checked: true,
      url,
      found: false,
      http_status: httpStatus,
      kind: 'missing',
      score: 0,
      url_count: 0,
      has_image_namespace: false,
      has_lastmod_count: 0,
      duplicate_count: 0,
      non_https_count: 0,
      sample_urls: [],
      all_urls: [],
      issues,
    }
  }

  const trimmed = xml.trim()
  const isUrlset = /<urlset\b/i.test(trimmed)
  const isSitemapIndex = /<sitemapindex\b/i.test(trimmed)
  if (!isUrlset && !isSitemapIndex) {
    issues.push({
      id: 'sitemap-invalid-root',
      severity: 'error',
      category: 'sitemap',
      message: 'XML does not contain a valid <urlset> or <sitemapindex> root element.',
      fix: 'Wrap entries in <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">.',
    })
    return {
      checked: true,
      url,
      found: true,
      http_status: httpStatus,
      kind: 'invalid',
      score: 15,
      url_count: 0,
      has_image_namespace: false,
      has_lastmod_count: 0,
      duplicate_count: 0,
      non_https_count: 0,
      sample_urls: [],
      all_urls: [],
      issues,
    }
  }

  const kind: 'urlset' | 'sitemapindex' = isSitemapIndex ? 'sitemapindex' : 'urlset'
  const hasSitemapsNs = /sitemaps\.org\/schemas\/sitemap\/0\.9/i.test(trimmed)
  const hasImageNs =
    /xmlns:image\s*=\s*["']https?:\/\/www\.google\.com\/schemas\/sitemap-image\/1\.1["']/i.test(
      trimmed,
    )

  const locMatches = Array.from(trimmed.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/gi))
  const lastmodMatches = Array.from(trimmed.matchAll(/<lastmod>\s*([\s\S]*?)\s*<\/lastmod>/gi))

  const seen = new Set<string>()
  const uniqueUrls: string[] = []
  let duplicateCount = 0
  let nonHttpsCount = 0
  let invalidUrlCount = 0

  for (const m of locMatches) {
    const rawLoc = (m[1] ?? '').trim().replace(/&amp;/g, '&')
    if (!rawLoc) continue
    try {
      const parsed = new URL(rawLoc)
      if (parsed.protocol !== 'https:') nonHttpsCount += 1
    } catch {
      invalidUrlCount += 1
    }
    if (seen.has(rawLoc)) {
      duplicateCount += 1
    } else {
      seen.add(rawLoc)
      uniqueUrls.push(rawLoc)
    }
  }

  let invalidLastmodCount = 0
  for (const m of lastmodMatches) {
    const val = (m[1] ?? '').trim()
    if (
      !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(val)
    ) {
      invalidLastmodCount += 1
    }
  }

  let score = 95
  if (!hasSitemapsNs) {
    score -= 12
    issues.push({
      id: 'sitemap-missing-xmlns',
      severity: 'warning',
      category: 'sitemap',
      message:
        'Sitemap root is missing standard xmlns="http://www.sitemaps.org/schemas/sitemap/0.9".',
      fix: 'Add xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" to the root element.',
    })
  }
  if (locMatches.length === 0) {
    score -= 60
    issues.push({
      id: 'sitemap-no-urls',
      severity: 'error',
      category: 'sitemap',
      message: 'Sitemap contains 0 <loc> URLs.',
      fix: 'Populate at least one canonical <url><loc>https://...</loc></url> entry.',
    })
  }
  if (locMatches.length > 50000) {
    score -= 20
    issues.push({
      id: 'sitemap-over-limit',
      severity: 'error',
      category: 'sitemap',
      message: `Sitemap contains ${locMatches.length} URLs, exceeding the 50,000 URL protocol cap.`,
      fix: 'Split into multiple sitemaps referenced from a <sitemapindex>.',
    })
  }
  if (invalidUrlCount > 0) {
    score -= 20
    issues.push({
      id: 'sitemap-invalid-urls',
      severity: 'error',
      category: 'sitemap',
      message: `${invalidUrlCount} <loc> entry(ies) are not valid absolute URLs.`,
      fix: 'Ensure every <loc> uses an absolute RFC-3986 URL starting with https://.',
    })
  }
  if (nonHttpsCount > 0) {
    score -= 10
    issues.push({
      id: 'sitemap-non-https',
      severity: 'warning',
      category: 'sitemap',
      message: `${nonHttpsCount} <loc> URL(s) use non-HTTPS schemes.`,
      fix: 'Upgrade all sitemap <loc> entries to canonical HTTPS URLs.',
    })
  }
  if (duplicateCount > 0) {
    score -= 10
    issues.push({
      id: 'sitemap-duplicates',
      severity: 'warning',
      category: 'sitemap',
      message: `Found ${duplicateCount} duplicate <loc> entry(ies).`,
      fix: 'Deduplicate <loc> URLs so crawl budget is not wasted.',
    })
  }
  if (invalidLastmodCount > 0) {
    score -= 8
    issues.push({
      id: 'sitemap-invalid-lastmod',
      severity: 'warning',
      category: 'sitemap',
      message: `${invalidLastmodCount} <lastmod> value(s) do not follow W3C ISO-8601 date format.`,
      fix: 'Format <lastmod> as YYYY-MM-DD or full ISO-8601 UTC timestamp.',
    })
  }
  if (!hasImageNs && kind === 'urlset') {
    score -= 5
    issues.push({
      id: 'sitemap-no-image-ns',
      severity: 'info',
      category: 'sitemap',
      message:
        'Sitemap does not declare xmlns:image for Google Image / SERP thumbnail discovery.',
      fix: 'Optional: add xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" and <image:image> tags for key hero/OG graphics.',
    })
  }

  return {
    checked: true,
    url,
    found: true,
    http_status: httpStatus,
    kind,
    score: clampScore(score),
    url_count: locMatches.length,
    has_image_namespace: hasImageNs,
    has_lastmod_count: lastmodMatches.length,
    duplicate_count: duplicateCount,
    non_https_count: nonHttpsCount,
    sample_urls: uniqueUrls.slice(0, 20),
    all_urls: uniqueUrls.slice(0, 200),
    issues,
  }
}

export function parseHreflangLinks(
  html: string,
  baseUrl?: string,
): Array<{ hreflang: string; href: string }> {
  const results: Array<{ hreflang: string; href: string }> = []
  const linkRe = /<link\b([^>]*?)>/gi
  let match: RegExpExecArray | null
  while ((match = linkRe.exec(html)) !== null) {
    const attrs = match[1] ?? ''
    const rel = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.toLowerCase() ?? ''
    if (!rel.split(/\s+/).includes('alternate')) continue
    const hreflang = /\bhreflang\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.trim()
    const rawHref = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.trim()
    if (!hreflang || !rawHref) continue
    let resolvedHref = rawHref
    if (baseUrl) {
      try {
        resolvedHref = new URL(rawHref, baseUrl).toString()
      } catch {
        resolvedHref = rawHref
      }
    }
    results.push({ hreflang, href: resolvedHref })
  }
  return results
}

function normalizeUrlForCompare(raw: string): string {
  try {
    const u = new URL(raw)
    u.hash = ''
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '')
    return u.toString()
  } catch {
    return raw.trim().replace(/\/+$/, '')
  }
}

function evaluateHreflangStatic(
  html: string,
  pageUrl?: string,
): { audit: HreflangAudit; normPageUrl: string | null } {
  const links = parseHreflangLinks(html, pageUrl)
  const issues: SiteAuditIssue[] = []
  const normPageUrl = pageUrl ? normalizeUrlForCompare(pageUrl) : null

  if (links.length === 0) {
    return {
      normPageUrl,
      audit: {
        checked: true,
        score: 100,
        entries: [],
        has_x_default: false,
        has_self_reference: false,
        invalid_codes: [],
        duplicate_codes: [],
        issues: [
          {
            id: 'hreflang-none',
            severity: 'info',
            category: 'hreflang',
            message:
              'No <link rel="alternate" hreflang="..."> annotations detected (fine for single-locale sites).',
            fix: 'If you serve multiple languages/regions, add bidirectional hreflang tags plus x-default.',
          },
        ],
      },
    }
  }

  const seenCodes = new Set<string>()
  const duplicateCodes = new Set<string>()
  const invalidCodes: string[] = []
  let hasXDefault = false
  let hasSelfRef = false

  const entries: HreflangEntry[] = links.map((l) => {
    const lower = l.hreflang.toLowerCase()
    if (lower === 'x-default') hasXDefault = true
    if (seenCodes.has(lower)) duplicateCodes.add(l.hreflang)
    seenCodes.add(lower)

    const validCode = BCP47_RE.test(l.hreflang)
    if (!validCode) invalidCodes.push(l.hreflang)

    if (normPageUrl && normalizeUrlForCompare(l.href) === normPageUrl) {
      hasSelfRef = true
    }

    return {
      hreflang: l.hreflang,
      href: l.href,
      valid_code: validCode,
      reciprocal_checked: false,
    }
  })

  if (invalidCodes.length > 0) {
    issues.push({
      id: 'hreflang-invalid-code',
      severity: 'error',
      category: 'hreflang',
      message: `Invalid BCP-47 hreflang code(s): ${invalidCodes.join(', ')}.`,
      fix: 'Use ISO 639-1 language codes (e.g. en, es, de) with optional ISO 3166-1 region (e.g. en-US) or x-default.',
    })
  }
  if (duplicateCodes.size > 0) {
    issues.push({
      id: 'hreflang-duplicate-code',
      severity: 'error',
      category: 'hreflang',
      message: `Duplicate hreflang code(s): ${Array.from(duplicateCodes).join(', ')}.`,
      fix: 'Map each language-region code to exactly one canonical alternate URL.',
    })
  }
  if (!hasXDefault) {
    issues.push({
      id: 'hreflang-no-x-default',
      severity: 'warning',
      category: 'hreflang',
      message: 'Missing hreflang="x-default" fallback link.',
      fix: 'Add <link rel="alternate" hreflang="x-default" href="..."> pointing to your default international page.',
    })
  }
  if (normPageUrl && !hasSelfRef) {
    issues.push({
      id: 'hreflang-no-self-ref',
      severity: 'error',
      category: 'hreflang',
      message: 'Page does not include a self-referencing hreflang link to itself.',
      fix: `Include a <link rel="alternate" hreflang="..." href="${pageUrl}"> entry referencing the current page URL.`,
    })
  }

  const errCount = issues.filter((i) => i.severity === 'error').length
  const warnCount = issues.filter((i) => i.severity === 'warning').length
  const score = clampScore(100 - errCount * 22 - warnCount * 10)

  return {
    normPageUrl,
    audit: {
      checked: true,
      score,
      entries,
      has_x_default: hasXDefault,
      has_self_reference: hasSelfRef,
      invalid_codes: invalidCodes,
      duplicate_codes: Array.from(duplicateCodes),
      issues,
    },
  }
}

export async function validateHreflangHtml(
  html: string,
  pageUrl?: string,
  opts: {
    checkReciprocal?: boolean
    fetchImpl?: FetchLike
    timeoutMs?: number
    userAgent?: string
    signal?: AbortSignal
  } = {},
): Promise<HreflangAudit> {
  const { audit, normPageUrl } = evaluateHreflangStatic(html, pageUrl)
  if (audit.entries.length === 0) return audit

  if (opts.checkReciprocal && normPageUrl) {
    const targets = audit.entries
      .filter((e) => normalizeUrlForCompare(e.href) !== normPageUrl)
      .slice(0, 6)

    await Promise.all(
      targets.map(async (entry) => {
        try {
          const fetched = await safeFetchText(entry.href, {
            fetchImpl: opts.fetchImpl,
            timeoutMs: opts.timeoutMs ?? 5000,
            maxBytes: 400_000,
            userAgent: opts.userAgent,
            signal: opts.signal,
          })
          entry.reciprocal_checked = true
          entry.reciprocal_status = fetched.status
          if (!fetched.ok) {
            entry.reciprocal_ok = false
            audit.issues.push({
              id: `hreflang-target-http-${entry.hreflang}`,
              severity: 'error',
              category: 'hreflang',
              message: `Alternate URL for "${entry.hreflang}" returned HTTP ${fetched.status}.`,
              fix: 'Ensure every hreflang target returns HTTP 200 and links back to this page.',
            })
            return
          }
          const remoteLinks = parseHreflangLinks(fetched.text, fetched.finalUrl)
          const linksBack = remoteLinks.some(
            (rl) => normalizeUrlForCompare(rl.href) === normPageUrl,
          )
          entry.reciprocal_ok = linksBack
          if (!linksBack) {
            audit.issues.push({
              id: `hreflang-missing-return-${entry.hreflang}`,
              severity: 'error',
              category: 'hreflang',
              message: `Reciprocal return tag missing: ${entry.href} (${entry.hreflang}) does not link back to ${pageUrl}.`,
              fix: `Add <link rel="alternate" hreflang="..." href="${pageUrl}"> to ${entry.href}.`,
            })
          }
        } catch (err) {
          entry.reciprocal_checked = true
          entry.reciprocal_ok = false
          audit.issues.push({
            id: `hreflang-fetch-err-${entry.hreflang}`,
            severity: 'warning',
            category: 'hreflang',
            message: `Could not verify reciprocal tag on ${entry.href}: ${err instanceof Error ? err.message : 'Fetch error'}.`,
            fix: 'Verify the alternate URL is publicly reachable over HTTPS and includes a reciprocal hreflang link.',
          })
        }
      }),
    )

    const errCount = audit.issues.filter((i) => i.severity === 'error').length
    const warnCount = audit.issues.filter((i) => i.severity === 'warning').length
    audit.score = clampScore(100 - errCount * 22 - warnCount * 10)
  }

  return audit
}

/**
 * STRICT GROUNDED SYNTHESIZER (ZERO HALLUCINATION):
 * Only populates JSON-LD and llms.txt fields from verified extracted DOM/input facts.
 * Never fabricates prices, ratings, review counts, author names, dates, or contact details.
 */
export function synthesizeGroundedRepair(facts: VerifiedDomFacts): GroundedRepairResult {
  const verifiedSources: string[] = []
  const missingDomFacts: MissingDomFact[] = []
  const graph: Record<string, unknown>[] = []

  const pageUrl = facts.canonical || facts.url
  const pageTitle = facts.title?.trim() || facts.headings.find((h) => h.level === 1)?.text?.trim()
  const pageDescription = facts.description?.trim()

  if (pageUrl) verifiedSources.push(`canonical/url: ${pageUrl}`)
  if (pageTitle) verifiedSources.push(`title/h1: ${pageTitle}`)
  if (pageDescription) verifiedSources.push(`meta description (${pageDescription.length} chars)`)
  if (facts.ogImage) verifiedSources.push(`og:image: ${facts.ogImage}`)

  if (facts.existingEntities.length > 0) {
    for (const ent of facts.existingEntities) {
      const patched: Record<string, unknown> = { ...ent.raw }
      delete patched['@context']

      if (!hasFieldValue(patched, 'url') && pageUrl) {
        patched.url = pageUrl
      }
      if (!hasFieldValue(patched, 'name') && pageTitle) {
        patched.name = pageTitle
      }
      if (
        (ent.type === 'Article' ||
          ent.type === 'BlogPosting' ||
          ent.type === 'NewsArticle' ||
          ent.type === 'TechArticle') &&
        !hasFieldValue(patched, 'headline') &&
        pageTitle
      ) {
        patched.headline = pageTitle
      }
      if (!hasFieldValue(patched, 'description') && pageDescription) {
        patched.description = pageDescription
      }
      if (!hasFieldValue(patched, 'image') && facts.ogImage) {
        patched.image = facts.ogImage
      }

      for (const reqField of ent.required_missing) {
        if (!hasFieldValue(patched, reqField)) {
          missingDomFacts.push({
            entity_type: ent.type,
            field: reqField,
            reason: `Required property "${reqField}" was not present in the inspected DOM/JSON-LD; omitted to prevent hallucination.`,
            action_required: `Add verified "${reqField}" directly from your source of truth before publishing.`,
          })
        }
      }

      graph.push(patched)
    }
  } else {
    const webPage: Record<string, unknown> = {
      '@type': 'WebPage',
    }
    if (pageUrl) webPage.url = pageUrl
    if (pageTitle) webPage.name = pageTitle
    if (pageDescription) webPage.description = pageDescription
    if (facts.lang) webPage.inLanguage = facts.lang
    if (facts.ogImage) {
      webPage.primaryImageOfPage = {
        '@type': 'ImageObject',
        url: facts.ogImage,
      }
    }
    graph.push(webPage)

    if (!pageTitle) {
      missingDomFacts.push({
        entity_type: 'WebPage',
        field: 'name',
        reason: 'No <title> or <h1> found in inspected input.',
        action_required: 'Add a clear <title> and single <h1> to your HTML.',
      })
    }
    if (!pageDescription) {
      missingDomFacts.push({
        entity_type: 'WebPage',
        field: 'description',
        reason: 'No <meta name="description"> found in inspected input.',
        action_required: 'Add a factual meta description summarizing the page.',
      })
    }
  }

  const jsonldPatch: Record<string, unknown> =
    graph.length === 1
      ? { '@context': 'https://schema.org', ...graph[0] }
      : { '@context': 'https://schema.org', '@graph': graph }

  const safeJsonLd = JSON.stringify(jsonldPatch, null, 2)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
  const jsonldScriptTag = `<script type="application/ld+json">\n${safeJsonLd}\n</script>`

  let siteHeading = pageTitle
  if (!siteHeading && pageUrl) {
    try {
      siteHeading = new URL(pageUrl).hostname
    } catch {
      siteHeading = undefined
    }
  }
  siteHeading = siteHeading || 'Site Overview'

  const llmsLines: string[] = [`# ${siteHeading}`, '']
  if (pageDescription) {
    llmsLines.push(`> ${pageDescription}`, '')
  } else {
    llmsLines.push(
      `> Verified structured summary generated from ${pageUrl || 'inspected source'} (add a concise 1-sentence site summary here).`,
      '',
    )
  }

  if (pageUrl) {
    llmsLines.push('## Primary Entry', `- [${siteHeading}](${pageUrl})`, '')
  }

  const uniqueSameOriginLinks: Array<{ href: string; text: string }> = []
  const seenHref = new Set<string>(pageUrl ? [pageUrl] : [])
  let pageOrigin: string | null = null
  try {
    if (pageUrl) pageOrigin = new URL(pageUrl).origin
  } catch {
    pageOrigin = null
  }
  for (const link of facts.links) {
    if (!link.href || seenHref.has(link.href)) continue
    try {
      const parsed = new URL(link.href)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue
      if (pageOrigin && parsed.origin !== pageOrigin) continue
      seenHref.add(link.href)
      uniqueSameOriginLinks.push({
        href: link.href,
        text: link.text.trim() || parsed.pathname,
      })
    } catch {
      continue
    }
    if (uniqueSameOriginLinks.length >= 12) break
  }

  if (uniqueSameOriginLinks.length > 0) {
    llmsLines.push('## Verified Public Pages')
    for (const item of uniqueSameOriginLinks) {
      llmsLines.push(`- [${item.text}](${item.href})`)
    }
    llmsLines.push('')
  }

  const sectionHeadings = facts.headings
    .filter((h) => h.level === 2 && h.text.trim().length > 0)
    .slice(0, 8)
  if (sectionHeadings.length > 0) {
    llmsLines.push('## Page Sections')
    for (const h of sectionHeadings) {
      llmsLines.push(`- ${h.text.trim()}`)
    }
    llmsLines.push('')
  }

  return {
    grounded: true,
    jsonld_patch: jsonldPatch,
    jsonld_script_tag: jsonldScriptTag,
    llms_txt_draft: `${llmsLines.join('\n').trim()}\n`,
    missing_dom_facts: missingDomFacts,
    verified_dom_sources: verifiedSources,
  }
}

function extractMetaTag(
  html: string,
  attrName: 'name' | 'property',
  key: string,
): string | undefined {
  const re1 = new RegExp(
    `<meta\\b[^>]*${attrName}\\s*=\\s*["']${key}["'][^>]*content\\s*=\\s*["']([^"']*)["'][^>]*>`,
    'i',
  )
  const re2 = new RegExp(
    `<meta\\b[^>]*content\\s*=\\s*["']([^"']*)["'][^>]*${attrName}\\s*=\\s*["']${key}["'][^>]*>`,
    'i',
  )
  return (re1.exec(html)?.[1] ?? re2.exec(html)?.[1])?.trim() || undefined
}

function defaultSkippedLlms(): LlmsTxtAudit {
  return {
    checked: false,
    found: false,
    score: 0,
    word_count: 0,
    estimated_tokens: 0,
    has_h1: false,
    has_blockquote: false,
    section_count: 0,
    link_count: 0,
    issues: [],
  }
}

function defaultSkippedRobots(): RobotsTxtAudit {
  return {
    checked: false,
    found: false,
    sitemaps: [],
    ai_crawlers: AI_CRAWLERS.map((c) => ({ bot: c.bot, owner: c.owner, status: 'unspecified' })),
    allowed_ai_count: 0,
    blocked_ai_count: 0,
    issues: [],
  }
}

function defaultSkippedSitemap(): SitemapAudit {
  return {
    checked: false,
    found: false,
    kind: 'missing',
    score: 0,
    url_count: 0,
    has_image_namespace: false,
    has_lastmod_count: 0,
    duplicate_count: 0,
    non_https_count: 0,
    sample_urls: [],
    issues: [],
  }
}

function computeGeoScore(params: {
  llms: LlmsTxtAudit
  robots: RobotsTxtAudit
  sitemap: SitemapAudit
  hreflang: HreflangAudit
  ogTitle?: string
  ogDescription?: string
  ogImage?: string
  canonical?: string
  h1Count: number
  titleLength: number
}): number {
  let score = 0
  let weightTotal = 0

  let metaScore = 40
  if (params.ogTitle) metaScore += 15
  if (params.ogDescription) metaScore += 15
  if (params.ogImage) metaScore += 15
  if (params.canonical) metaScore += 10
  if (params.h1Count === 1) metaScore += 5
  if (params.titleLength > 60) metaScore -= 10
  score += clampScore(metaScore) * 0.35
  weightTotal += 0.35

  if (params.llms.checked) {
    score += params.llms.score * 0.25
    weightTotal += 0.25
  }
  if (params.robots.checked) {
    const robotsScore = params.robots.found
      ? clampScore(
          100 -
            params.robots.blocked_ai_count * 15 -
            (params.robots.sitemaps.length === 0 ? 10 : 0),
        )
      : 40
    score += robotsScore * 0.2
    weightTotal += 0.2
  }
  if (params.sitemap.checked) {
    score += params.sitemap.score * 0.15
    weightTotal += 0.15
  }
  if (params.hreflang.checked && params.hreflang.entries.length > 0) {
    score += params.hreflang.score * 0.05
    weightTotal += 0.05
  }

  return clampScore(weightTotal > 0 ? score / weightTotal : metaScore)
}

export async function auditUrlSchemaAndGeo(
  rawUrl: string,
  opts: AuditUrlSchemaGeoOptions = {},
): Promise<SchemaGeoAuditResult> {
  const operationId = opts.operationId ?? generateOperationId('audit')
  const safeUrl = assertSafePublicUrl(rawUrl)
  const origin = safeUrl.origin
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const includeProbes = opts.includeGeoProbes !== false

  const [pageRes, llmsRes, robotsRes, sitemapRes] = await Promise.all([
    safeFetchText(safeUrl.toString(), {
      fetchImpl,
      timeoutMs: 9000,
      maxBytes: 1_500_000,
      userAgent: opts.userAgent,
      signal: opts.signal,
    }),
    includeProbes
      ? safeFetchText(`${origin}/llms.txt`, {
          fetchImpl,
          timeoutMs: 5000,
          maxBytes: 300_000,
          userAgent: opts.userAgent,
          signal: opts.signal,
          accept: 'text/markdown,text/plain;q=0.9,*/*;q=0.8',
        }).catch(() => null)
      : Promise.resolve(null),
    includeProbes
      ? safeFetchText(`${origin}/robots.txt`, {
          fetchImpl,
          timeoutMs: 5000,
          maxBytes: 200_000,
          userAgent: opts.userAgent,
          signal: opts.signal,
          accept: 'text/plain,*/*;q=0.8',
        }).catch(() => null)
      : Promise.resolve(null),
    includeProbes
      ? safeFetchText(`${origin}/sitemap.xml`, {
          fetchImpl,
          timeoutMs: 5000,
          maxBytes: 800_000,
          userAgent: opts.userAgent,
          signal: opts.signal,
          accept: 'application/xml,text/xml;q=0.9,*/*;q=0.8',
        }).catch(() => null)
      : Promise.resolve(null),
  ])

  if (!pageRes.ok) {
    throw new Error(`Target URL returned HTTP ${pageRes.status}`)
  }

  const html = pageRes.text
  const extracted = extractHtmlPage(html, pageRes.finalUrl, { maxTextChars: 30000 })
  const rawJsonLdBlocks = extractRawJsonLdScriptBlocks(html)
  const schemaAudit = validateJsonLdBlocks(rawJsonLdBlocks)

  const llmsAudit = includeProbes
    ? validateLlmsTxt(llmsRes?.ok ? llmsRes.text : null, `${origin}/llms.txt`, llmsRes?.status)
    : defaultSkippedLlms()

  const robotsAudit = includeProbes
    ? auditRobotsTxt(
        robotsRes?.ok ? robotsRes.text : null,
        `${origin}/robots.txt`,
        robotsRes?.status,
      )
    : defaultSkippedRobots()

  let finalSitemapRes = sitemapRes
  let sitemapUrlChecked = `${origin}/sitemap.xml`
  if (includeProbes && (!finalSitemapRes || !finalSitemapRes.ok) && robotsAudit.sitemaps.length > 0) {
    const candidate = robotsAudit.sitemaps[0]!
    try {
      assertSafePublicUrl(candidate)
      sitemapUrlChecked = candidate
      finalSitemapRes = await safeFetchText(candidate, {
        fetchImpl,
        timeoutMs: 5000,
        maxBytes: 800_000,
        userAgent: opts.userAgent,
        signal: opts.signal,
      }).catch(() => null)
    } catch {
      // Ignore unsafe sitemap URL.
    }
  }

  const sitemapAuditFull = includeProbes
    ? validateSitemapXml(
        finalSitemapRes?.ok ? finalSitemapRes.text : null,
        sitemapUrlChecked,
        finalSitemapRes?.status,
      )
    : { ...defaultSkippedSitemap(), all_urls: [] }
  const { all_urls: _allUrls, ...sitemapAudit } = sitemapAuditFull

  const hreflangAudit = await validateHreflangHtml(html, pageRes.finalUrl, {
    checkReciprocal: opts.mode !== 'quick',
    fetchImpl,
    userAgent: opts.userAgent,
    signal: opts.signal,
  })

  const metaIssues: SiteAuditIssue[] = []
  const h1Count = extracted.headings.filter((h) => h.level === 1).length
  const titleLength = extracted.title.length
  const twitterCard = extractMetaTag(html, 'name', 'twitter:card')
  const ogTitle =
    extracted.openGraph['title'] || extracted.openGraph['og:title'] || extracted.title || undefined
  const ogDescription =
    extracted.openGraph['description'] ||
    extracted.openGraph['og:description'] ||
    extracted.description ||
    undefined
  const ogImage =
    extracted.openGraph['image'] ||
    extracted.openGraph['og:image'] ||
    extractMetaTag(html, 'name', 'twitter:image')

  if (h1Count !== 1) {
    metaIssues.push({
      id: 'meta-h1-count',
      severity: h1Count === 0 ? 'error' : 'warning',
      category: 'meta',
      message: `Page has ${h1Count} <h1> tag(s); recommended is exactly 1.`,
      fix: 'Render a single descriptive <h1> heading in initial SSR HTML.',
    })
  }
  if (titleLength === 0) {
    metaIssues.push({
      id: 'meta-title-missing',
      severity: 'error',
      category: 'meta',
      message: 'Page is missing a <title> element.',
      fix: 'Add a concise <title> within 60 characters.',
    })
  } else if (titleLength > 60) {
    metaIssues.push({
      id: 'meta-title-long',
      severity: 'warning',
      category: 'meta',
      message: `<title> is ${titleLength} characters (>60 chars may truncate in SERPs).`,
      fix: 'Tighten <title> to 60 characters or fewer.',
    })
  }
  if (!extracted.canonical) {
    metaIssues.push({
      id: 'meta-canonical-missing',
      severity: 'warning',
      category: 'meta',
      message: 'Missing <link rel="canonical"> tag.',
      fix: `Add <link rel="canonical" href="${pageRes.finalUrl}" />.`,
    })
  }
  if (!ogImage) {
    metaIssues.push({
      id: 'meta-og-image-missing',
      severity: 'warning',
      category: 'meta',
      message: 'Missing og:image / twitter:image for rich SERP & social preview thumbnails.',
      fix: 'Add a 1200x630 og:image and twitter:image tag.',
    })
  }

  const geoScore = computeGeoScore({
    llms: llmsAudit,
    robots: robotsAudit,
    sitemap: sitemapAudit,
    hreflang: hreflangAudit,
    ogTitle,
    ogDescription,
    ogImage,
    canonical: extracted.canonical,
    h1Count,
    titleLength,
  })

  const combinedScore = clampScore(schemaAudit.schemaScore * 0.55 + geoScore * 0.45)

  const allIssues: SiteAuditIssue[] = [
    ...schemaAudit.issues,
    ...metaIssues,
    ...llmsAudit.issues,
    ...robotsAudit.issues,
    ...sitemapAudit.issues,
    ...hreflangAudit.issues.filter((i) => i.id !== 'hreflang-none'),
  ]

  const recommendations = allIssues
    .filter((i) => i.severity === 'error' || i.severity === 'warning')
    .slice(0, 6)
    .map((i) => `[${i.category.toUpperCase()}] ${i.fix}`)
  if (recommendations.length === 0) {
    recommendations.push(
      'Schema.org JSON-LD and GEO endpoints (/llms.txt, /robots.txt, /sitemap.xml) pass baseline checks.',
    )
  }

  const groundedRepair = synthesizeGroundedRepair({
    url: pageRes.finalUrl,
    title: extracted.title,
    description: extracted.description,
    canonical: extracted.canonical,
    ogImage,
    lang: extracted.lang,
    headings: extracted.headings,
    links: extracted.links,
    existingEntities: schemaAudit.entities,
  })

  const wordCount = extracted.text.split(/\s+/).filter(Boolean).length

  return {
    operation_id: operationId,
    input_kind: 'url',
    target_url: pageRes.finalUrl,
    score: combinedScore,
    schema_score: schemaAudit.schemaScore,
    geo_score: geoScore,
    summary: `Audited ${pageRes.finalUrl}: Combined ${combinedScore}/100 (Schema ${schemaAudit.schemaScore}/100, GEO ${geoScore}/100). Found ${schemaAudit.entities.length} JSON-LD entity(ies), ${schemaAudit.richResultsEligible.length} Rich Result eligible, /llms.txt ${llmsAudit.found ? 'found' : 'missing'}.`,
    word_count: wordCount,
    recommendations,
    entities: schemaAudit.entities,
    rich_results_eligible: schemaAudit.richResultsEligible,
    issues: allIssues,
    open_graph: {
      title: ogTitle,
      description: ogDescription,
      image: ogImage,
      canonical: extracted.canonical,
      twitter_card: twitterCard,
      h1_count: h1Count,
      title_length: titleLength,
    },
    llms_txt: llmsAudit,
    robots_txt: robotsAudit,
    sitemap_xml: sitemapAudit,
    hreflang: hreflangAudit,
    grounded_repair: groundedRepair,
    generated_at: new Date().toISOString(),
  }
}

export function auditRawSchemaAndGeo(
  rawInput: string,
  options: {
    operationId?: string
    mode?: 'quick' | 'detailed'
    baseUrl?: string
  } = {},
): SchemaGeoAuditResult {
  const operationId = options.operationId ?? generateOperationId('audit')
  const mode = options.mode ?? 'detailed'
  const trimmed = rawInput.trim()
  const looksJson = trimmed.startsWith('{') || trimmed.startsWith('[')
  const looksHtml =
    /<(?:!doctype|html|head|body|script|meta|link|h[1-6]|div|section|article)\b/i.test(trimmed)

  if (looksJson) {
    const schemaAudit = validateJsonLdBlocks([trimmed])
    const geoScore = schemaAudit.schemaScore
    const combined = schemaAudit.schemaScore
    const groundedRepair = synthesizeGroundedRepair({
      headings: [],
      links: [],
      existingEntities: schemaAudit.entities,
    })
    const recs = schemaAudit.issues
      .filter((i) => i.severity !== 'info')
      .slice(0, 6)
      .map((i) => `[${i.category.toUpperCase()}] ${i.fix}`)
    if (recs.length === 0) {
      recs.push('JSON-LD syntax and Google Rich Results required properties pass validation.')
    }

    return {
      operation_id: operationId,
      input_kind: 'jsonld',
      score: combined,
      schema_score: schemaAudit.schemaScore,
      geo_score: geoScore,
      summary: `Validated raw JSON-LD (${schemaAudit.entities.length} entity(ies)): Score ${combined}/100, ${schemaAudit.richResultsEligible.length} Rich Results eligible, ${schemaAudit.issues.filter((i) => i.severity === 'error').length} error(s).`,
      word_count: trimmed.split(/\s+/).filter(Boolean).length,
      recommendations: recs,
      entities: schemaAudit.entities,
      rich_results_eligible: schemaAudit.richResultsEligible,
      issues: schemaAudit.issues,
      open_graph: { h1_count: 0, title_length: 0 },
      llms_txt: defaultSkippedLlms(),
      robots_txt: defaultSkippedRobots(),
      sitemap_xml: defaultSkippedSitemap(),
      hreflang: {
        checked: false,
        score: 100,
        entries: [],
        has_x_default: false,
        has_self_reference: false,
        invalid_codes: [],
        duplicate_codes: [],
        issues: [],
      },
      grounded_repair: groundedRepair,
      generated_at: new Date().toISOString(),
    }
  }

  if (looksHtml) {
    const fallbackBase = options.baseUrl || 'https://example.com'
    const extracted = extractHtmlPage(trimmed, fallbackBase, { maxTextChars: 30000 })
    const rawBlocks = extractRawJsonLdScriptBlocks(trimmed)
    const schemaAudit = validateJsonLdBlocks(rawBlocks)
    const h1Count = extracted.headings.filter((h) => h.level === 1).length
    const titleLength = extracted.title.length
    const ogTitle =
      extracted.openGraph['title'] ||
      extracted.openGraph['og:title'] ||
      extracted.title ||
      undefined
    const ogDescription =
      extracted.openGraph['description'] ||
      extracted.openGraph['og:description'] ||
      extracted.description ||
      undefined
    const ogImage =
      extracted.openGraph['image'] ||
      extracted.openGraph['og:image'] ||
      extractMetaTag(trimmed, 'name', 'twitter:image')
    const twitterCard = extractMetaTag(trimmed, 'name', 'twitter:card')

    const { audit: hreflangAudit } = evaluateHreflangStatic(
      trimmed,
      extracted.canonical || options.baseUrl,
    )

    const metaIssues: SiteAuditIssue[] = []
    if (h1Count !== 1) {
      metaIssues.push({
        id: 'meta-h1-count',
        severity: h1Count === 0 ? 'error' : 'warning',
        category: 'meta',
        message: `HTML snippet has ${h1Count} <h1> tag(s); recommended is exactly 1.`,
        fix: 'Ensure the page renders exactly one <h1> tag.',
      })
    }
    if (titleLength > 60) {
      metaIssues.push({
        id: 'meta-title-long',
        severity: 'warning',
        category: 'meta',
        message: `<title> length is ${titleLength} chars (>60 chars).`,
        fix: 'Shorten <title> to 60 characters or fewer.',
      })
    }
    if (!ogImage) {
      metaIssues.push({
        id: 'meta-og-image',
        severity: 'warning',
        category: 'meta',
        message: 'No og:image found in HTML head.',
        fix: 'Add <meta property="og:image" content="https://..." />.',
      })
    }

    const geoScore = computeGeoScore({
      llms: defaultSkippedLlms(),
      robots: defaultSkippedRobots(),
      sitemap: defaultSkippedSitemap(),
      hreflang: hreflangAudit,
      ogTitle,
      ogDescription,
      ogImage,
      canonical: extracted.canonical,
      h1Count,
      titleLength,
    })

    const combinedScore = clampScore(schemaAudit.schemaScore * 0.65 + geoScore * 0.35)
    const allIssues = [
      ...schemaAudit.issues,
      ...metaIssues,
      ...hreflangAudit.issues.filter((i) => i.id !== 'hreflang-none'),
    ]
    const recs = allIssues
      .filter((i) => i.severity !== 'info')
      .slice(0, 6)
      .map((i) => `[${i.category.toUpperCase()}] ${i.fix}`)
    if (recs.length === 0) {
      recs.push('HTML JSON-LD blocks and OpenGraph metadata meet baseline standards.')
    }

    const groundedRepair = synthesizeGroundedRepair({
      url: extracted.canonical || options.baseUrl,
      title: extracted.title,
      description: extracted.description,
      canonical: extracted.canonical,
      ogImage,
      lang: extracted.lang,
      headings: extracted.headings,
      links: extracted.links,
      existingEntities: schemaAudit.entities,
    })

    return {
      operation_id: operationId,
      input_kind: 'html',
      target_url: extracted.canonical || options.baseUrl,
      score: combinedScore,
      schema_score: schemaAudit.schemaScore,
      geo_score: geoScore,
      summary: `Audited HTML source (${schemaAudit.entities.length} JSON-LD entity(ies)): Combined ${combinedScore}/100 (Schema ${schemaAudit.schemaScore}/100, GEO ${geoScore}/100).`,
      word_count: extracted.text.split(/\s+/).filter(Boolean).length,
      recommendations: recs,
      entities: schemaAudit.entities,
      rich_results_eligible: schemaAudit.richResultsEligible,
      issues: allIssues,
      open_graph: {
        title: ogTitle,
        description: ogDescription,
        image: ogImage,
        canonical: extracted.canonical,
        twitter_card: twitterCard,
        h1_count: h1Count,
        title_length: titleLength,
      },
      llms_txt: defaultSkippedLlms(),
      robots_txt: defaultSkippedRobots(),
      sitemap_xml: defaultSkippedSitemap(),
      hreflang: hreflangAudit,
      grounded_repair: groundedRepair,
      generated_at: new Date().toISOString(),
    }
  }

  const words = trimmed.split(/\s+/).filter(Boolean)
  const wordCount = words.length
  const hasHeadings = /(?:^|\n)#{1,3}\s+/.test(trimmed)
  const hasLinks = /https?:\/\//i.test(trimmed)
  let score = 50
  if (wordCount >= 30) score += 20
  if (wordCount >= 80) score += 10
  if (hasHeadings) score += 10
  if (hasLinks) score += 10
  score = clampScore(score)

  const h1Match = /(?:^|\n)#\s+(.+)/.exec(trimmed)
  const headingList = h1Match ? [{ level: 1, text: h1Match[1]!.trim() }] : []
  const linkMatches = Array.from(trimmed.matchAll(/https?:\/\/[^\s)]+/g)).map((m) => ({
    href: m[0],
    text: m[0],
  }))

  const recs: string[] = []
  if (!hasHeadings) {
    recs.push('Add clear H1/H2 headings or paste raw HTML / JSON-LD / a live URL.')
  }
  if (!hasLinks) {
    recs.push(
      'Include canonical HTTPS links or audit a live page URL to inspect /llms.txt and /robots.txt.',
    )
  }
  if (recs.length === 0) {
    recs.push(
      'Copy structure passes baseline readiness. Paste a live URL or JSON-LD block to validate Google Rich Results.',
    )
  }

  const groundedRepair = synthesizeGroundedRepair({
    title: headingList[0]?.text,
    description: trimmed.slice(0, 160),
    headings: headingList,
    links: linkMatches,
    existingEntities: [],
  })

  return {
    operation_id: operationId,
    input_kind: 'text',
    score,
    schema_score: 40,
    geo_score: score,
    summary:
      mode === 'detailed'
        ? `Analyzed ${wordCount} words in detailed mode with readiness score ${score}/100.`
        : `Analyzed ${wordCount} words with readiness score ${score}/100.`,
    word_count: wordCount,
    recommendations: recs,
    entities: [],
    rich_results_eligible: [],
    issues: [
      {
        id: 'text-no-jsonld',
        severity: 'info',
        category: 'schema',
        message:
          'Plain text input contains no JSON-LD blocks. Switch to URL or JSON-LD mode for full Schema.org validation.',
        fix: 'Use the grounded WebPage JSON-LD patch below or audit a live URL.',
      },
    ],
    open_graph: {
      title: headingList[0]?.text,
      h1_count: headingList.length,
      title_length: (headingList[0]?.text ?? '').length,
    },
    llms_txt: defaultSkippedLlms(),
    robots_txt: defaultSkippedRobots(),
    sitemap_xml: defaultSkippedSitemap(),
    hreflang: {
      checked: false,
      score: 100,
      entries: [],
      has_x_default: false,
      has_self_reference: false,
      invalid_codes: [],
      duplicate_codes: [],
      issues: [],
    },
    grounded_repair: groundedRepair,
    generated_at: new Date().toISOString(),
  }
}
