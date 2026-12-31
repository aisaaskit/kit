import type { FaqItem } from '@aisaaskit/kit/seo'

export type PseoPageKind = 'alternative' | 'comparison' | 'tool' | 'template' | 'guide' | 'landing'

export type PseoChangeFreq =
  | 'always'
  | 'hourly'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'yearly'
  | 'never'

export interface PseoBreadcrumbEntry {
  name: string
  path?: string
  url?: string
}

export interface PseoWebApplicationOverride {
  name?: string
  description?: string
  applicationCategory?: string
  operatingSystem?: string
  price?: string
  priceCurrency?: string
}

export interface PseoComparisonRow {
  feature: string
  ours: string
  competitor: string
}

export interface PseoPageSection {
  heading: string
  content: string
}

export interface PseoPageEntry {
  /** Route path starting with `/` (e.g. `/alternatives/paddle` or `/tools/json-formatter`). */
  path: string
  /** Optional explicit slug (auto-derived from `path` when omitted). */
  slug?: string
  kind?: PseoPageKind
  /** Page `<title>` (before optional `site.brandSuffix` if `includeBrandSuffix !== false`). */
  title: string
  /** Whether to append `site.brandSuffix` to `title` (default: `true` when `site.brandSuffix` is set). */
  includeBrandSuffix?: boolean
  /** Meta description (must be unique across manifest). */
  description: string
  /** Primary visible `<h1>` heading. */
  h1?: string
  /** Plain text, Markdown, or HTML body content used for word-count checks and MDX generation. */
  body?: string
  /** Optional structured body sections concatenated with `body` for word-count checks & MDX output. */
  sections?: readonly PseoPageSection[]
  /** Optional comparison table rows (rendered into MDX and counted toward page prose). */
  comparisonRows?: readonly PseoComparisonRow[]
  /** Per-page minimum word count override. */
  minWords?: number
  /** Canonical FAQ items used to generate both `<details>` HTML and `FAQPage` JSON-LD. */
  faqs?: readonly FaqItem[]
  /** Optional pre-rendered HTML snippet of `<details>` FAQ items to verify 100% parity with `faqs` / `FAQPage` JSON-LD. */
  faqDetailsHtml?: string
  /** Optional custom `FAQPage` JSON-LD object to verify 100% parity against `<details>` / `faqs`. */
  faqJsonLd?: Record<string, unknown>
  /** Optional full rendered page HTML to validate `<details>` <-> `FAQPage` JSON-LD parity directly. */
  renderedHtml?: string
  /** Optional explicit breadcrumbs (defaults to Home -> Section -> Page). */
  breadcrumbs?: readonly PseoBreadcrumbEntry[]
  /** Optional WebApplication JSON-LD overrides. */
  appSchema?: PseoWebApplicationOverride
  /** Optional ISO date string (YYYY-MM-DD or full ISO) for Sitemap `<lastmod>`. */
  lastmod?: string
  changefreq?: PseoChangeFreq
  priority?: number
  locale?: string
  noindex?: boolean
  tags?: readonly string[]
  frontmatter?: Record<string, unknown>
}

export interface PseoValidationRules {
  /** Maximum decoded character length for `<title>` (default: 60). */
  maxTitleLength?: number
  /** Minimum character length for meta description (default: 40). */
  minDescriptionLength?: number
  /** Maximum character length for meta description (default: 165). */
  maxDescriptionLength?: number
  /** Default minimum word count floor when kind-specific floor is not set (default: 180). */
  minWordsDefault?: number
  /** Per-kind minimum word count floors (defaults: alternative/comparison=300, tool=200, template/guide/landing=180). */
  minWordsByKind?: Partial<Record<PseoPageKind, number>>
  /** Require at least 1 FAQ item on comparison / alternative pages (default: true). */
  requireFaqForComparisons?: boolean
}

export interface PseoSiteConfig {
  name: string
  baseUrl: string
  summary?: string
  brandSuffix?: string
  defaultLocale?: string
  applicationCategory?: string
  operatingSystem?: string
  defaultPrice?: string
  defaultPriceCurrency?: string
}

export interface PseoManifest {
  site: PseoSiteConfig
  rules?: PseoValidationRules
  pages: readonly PseoPageEntry[]
}

export type PseoValidationIssueCode =
  | 'INVALID_SITE_URL'
  | 'EMPTY_MANIFEST'
  | 'INVALID_PAGE_PATH'
  | 'DUPLICATE_PAGE_PATH'
  | 'TITLE_MISSING'
  | 'TITLE_TOO_LONG'
  | 'DUPLICATE_TITLE'
  | 'DESCRIPTION_MISSING'
  | 'DESCRIPTION_LENGTH'
  | 'DUPLICATE_DESCRIPTION'
  | 'THIN_CONTENT'
  | 'FAQ_MISSING'
  | 'FAQ_INVALID_ITEM'
  | 'FAQ_DETAILS_JSONLD_MISMATCH'
  | 'MALFORMED_JSONLD'
  | 'UNDEFINED_LEAK'

export interface PseoValidationIssue {
  code: PseoValidationIssueCode
  severity: 'error' | 'warning'
  path?: string
  message: string
  details?: Record<string, unknown>
}

export interface PseoValidationReport {
  ok: boolean
  summary: {
    totalPages: number
    validPages: number
    errorCount: number
    warningCount: number
  }
  issues: PseoValidationIssue[]
}

export interface GeneratedPseoPageArtifact {
  path: string
  slug: string
  kind: PseoPageKind
  canonicalUrl: string
  title: string
  description: string
  h1: string
  wordCount: number
  noindex: boolean
  faqDetailsHtml: string
  jsonLd: {
    breadcrumbList: Record<string, unknown>
    faqPage: Record<string, unknown> | null
    webApplication: Record<string, unknown>
    scriptTags: string
  }
  mdx: string
  data: {
    path: string
    slug: string
    kind: PseoPageKind
    canonicalUrl: string
    title: string
    description: string
    h1: string
    wordCount: number
    locale: string
    noindex: boolean
    lastmod?: string
    tags: string[]
    faqs: FaqItem[]
    breadcrumbs: Array<{ name: string; url: string }>
    comparisonRows?: PseoComparisonRow[]
    frontmatter: Record<string, unknown>
  }
}

export interface GeneratePseoArtifactsOptions {
  /** Throw `AisaasError('VALIDATION_ERROR', ...)` if `validatePseoManifest` reports errors (default: `false`). */
  strict?: boolean
  /** Override ISO timestamp embedded in `astroDataManifest.generatedAt`. */
  generatedAt?: string
  /** Optional custom sitemap URL in `llms.txt` (defaults to `${baseUrl}/sitemap.xml`). */
  sitemapUrl?: string
}

export interface GeneratedPseoArtifacts {
  validation: PseoValidationReport
  sitemapXml: string
  llmsTxtFragment: string
  llmsTxt: string
  pages: GeneratedPseoPageArtifact[]
  astroDataManifest: {
    schemaVersion: '1.0'
    generatedAt: string
    site: {
      name: string
      baseUrl: string
      defaultLocale: string
    }
    pages: GeneratedPseoPageArtifact['data'][]
  }
  /** Ready-to-write relative file paths -> UTF-8 string contents. */
  files: Record<string, string>
}
