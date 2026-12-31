import { AisaasError } from '@aisaaskit/core'
import {
  buildBreadcrumbListJsonLd,
  buildFaqPageJsonLd,
  buildLlmsTxt,
  buildWebApplicationJsonLd,
  serializeJsonLdSafe,
  type FaqItem,
  type LlmsTxtSection,
} from '@aisaaskit/kit/seo'
import type {
  GeneratedPseoArtifacts,
  GeneratedPseoPageArtifact,
  GeneratePseoArtifactsOptions,
  PseoManifest,
  PseoPageEntry,
  PseoPageKind,
} from './types.js'
import {
  collectPageProseText,
  countContentWords,
  inferPageKind,
  renderFaqDetailsHtml,
  resolveFullPageTitle,
  validatePseoManifest,
} from './validator.js'

function escapeXml(value: string): string {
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
        return '&apos;'
      default:
        return ch
    }
  })
}

function normalizeBaseUrl(raw: string): string {
  const parsed = new URL(raw)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AisaasError('VALIDATION_ERROR', `site.baseUrl must be http(s)://, got "${raw}"`)
  }
  return parsed.toString().replace(/\/+$/, '')
}

function normalizePagePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === '/') return '/'
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withLeading.replace(/\/+$/, '') || '/'
}

function deriveSlug(page: PseoPageEntry, normalizedPath: string): string {
  if (page.slug && page.slug.trim()) {
    return page.slug.trim().replace(/^\/+|\/+$/g, '')
  }
  const stripped = normalizedPath.replace(/^\/+|\/+$/g, '')
  return stripped || 'index'
}

function kindToSectionLabel(kind: PseoPageKind): string {
  switch (kind) {
    case 'alternative':
      return 'Alternatives'
    case 'comparison':
      return 'Comparisons'
    case 'tool':
      return 'Tools'
    case 'template':
      return 'Templates'
    case 'guide':
      return 'Guides'
    case 'landing':
    default:
      return 'Pages'
  }
}

function buildPageBreadcrumbs(
  baseUrl: string,
  siteName: string,
  page: PseoPageEntry,
  normalizedPath: string,
  kind: PseoPageKind,
): Array<{ name: string; url: string }> {
  if (Array.isArray(page.breadcrumbs) && page.breadcrumbs.length > 0) {
    return page.breadcrumbs.map((crumb) => ({
      name: crumb.name.trim(),
      url: crumb.url
        ? crumb.url.trim()
        : `${baseUrl}${normalizePagePath(crumb.path ?? '/')}`,
    }))
  }

  const out: Array<{ name: string; url: string }> = [{ name: siteName, url: `${baseUrl}/` }]
  const segments = normalizedPath.split('/').filter(Boolean)
  if (segments.length >= 2) {
    const parentSegment = segments[0]!
    out.push({
      name: kindToSectionLabel(kind),
      url: `${baseUrl}/${parentSegment}`,
    })
  }
  out.push({
    name: (page.h1 ?? page.title).trim(),
    url: `${baseUrl}${normalizedPath}`,
  })
  return out
}

function yamlScalar(value: unknown): string {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (value === null || value === undefined) return 'null'
  return JSON.stringify(String(value))
}

function buildMdxDocument(
  page: PseoPageEntry,
  data: GeneratedPseoPageArtifact['data'],
  faqDetailsHtml: string,
  scriptTags: string,
): string {
  const fmLines: string[] = [
    '---',
    `title: ${yamlScalar(data.title)}`,
    `description: ${yamlScalar(data.description)}`,
    `path: ${yamlScalar(data.path)}`,
    `canonicalUrl: ${yamlScalar(data.canonicalUrl)}`,
    `kind: ${yamlScalar(data.kind)}`,
    `locale: ${yamlScalar(data.locale)}`,
    `noindex: ${yamlScalar(data.noindex)}`,
  ]
  if (data.lastmod) {
    fmLines.push(`lastmod: ${yamlScalar(data.lastmod)}`)
  }
  if (data.tags.length > 0) {
    fmLines.push(`tags: [${data.tags.map((t) => yamlScalar(t)).join(', ')}]`)
  }
  for (const [k, v] of Object.entries(data.frontmatter)) {
    if (
      ['title', 'description', 'path', 'canonicalUrl', 'kind', 'locale', 'noindex', 'lastmod', 'tags'].includes(
        k,
      )
    ) {
      continue
    }
    fmLines.push(`${k}: ${yamlScalar(v)}`)
  }
  fmLines.push('---', '')

  const bodyLines: string[] = [`# ${data.h1}`, '']

  if (page.body && page.body.trim()) {
    bodyLines.push(page.body.trim(), '')
  }

  if (Array.isArray(page.sections) && page.sections.length > 0) {
    for (const sec of page.sections) {
      bodyLines.push(`## ${sec.heading.trim()}`, '', sec.content.trim(), '')
    }
  }

  if (Array.isArray(page.comparisonRows) && page.comparisonRows.length > 0) {
    bodyLines.push('## Feature Comparison', '', '| Feature | Ours | Alternative |', '| --- | --- | --- |')
    for (const row of page.comparisonRows) {
      const esc = (cell: string) => cell.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
      bodyLines.push(`| ${esc(row.feature)} | ${esc(row.ours)} | ${esc(row.competitor)} |`)
    }
    bodyLines.push('')
  }

  if (faqDetailsHtml) {
    bodyLines.push('## Frequently Asked Questions', '', faqDetailsHtml, '')
  }

  if (scriptTags) {
    bodyLines.push(scriptTags, '')
  }

  return `${fmLines.join('\n')}${bodyLines.join('\n')}`
}

/**
 * Generates standardized pSEO & GEO build artifacts from a declarative manifest:
 * - RFC-compliant Sitemap XML (excluding `noindex: true` pages)
 * - GEO `llms.txt` fragment and full `llms.txt`
 * - Per-page `BreadcrumbList`, `FAQPage`, and `WebApplication` JSON-LD (paired with 100%-consistent `<details>` FAQ HTML)
 * - Astro/MDX source files + structured JSON data manifest
 */
export function generatePseoArtifacts(
  manifest: PseoManifest,
  options: GeneratePseoArtifactsOptions = {},
): GeneratedPseoArtifacts {
  const validation = validatePseoManifest(manifest)
  if (options.strict && !validation.ok) {
    const summary = validation.issues
      .filter((i) => i.severity === 'error')
      .map((i) => `[${i.code}] ${i.message}`)
      .join('; ')
    throw new AisaasError('VALIDATION_ERROR', `pSEO manifest validation failed: ${summary}`, {
      details: { validation },
    })
  }

  const baseUrl = normalizeBaseUrl(manifest.site.baseUrl)
  const siteName = manifest.site.name.trim()
  const defaultLocale = manifest.site.defaultLocale?.trim() || 'en'
  const generatedAt = options.generatedAt ?? new Date().toISOString()

  const pages: GeneratedPseoPageArtifact[] = []
  const files: Record<string, string> = {}
  const sectionsByKind = new Map<PseoPageKind, Array<{ label: string; url: string; description: string }>>()

  for (const page of manifest.pages) {
    const normalizedPath = normalizePagePath(page.path)
    const slug = deriveSlug(page, normalizedPath)
    const kind = inferPageKind(page)
    const canonicalUrl = `${baseUrl}${normalizedPath}`
    const title = resolveFullPageTitle(page, manifest.site.brandSuffix)
    const description = page.description.trim()
    const h1 = (page.h1 ?? page.title).trim()
    const wordCount = countContentWords(collectPageProseText(page))
    const noindex = page.noindex === true
    const faqs: FaqItem[] = Array.isArray(page.faqs)
      ? page.faqs.map((f) => ({ question: f.question.trim(), answer: f.answer.trim() }))
      : []

    const breadcrumbs = buildPageBreadcrumbs(baseUrl, siteName, page, normalizedPath, kind)
    const breadcrumbList = buildBreadcrumbListJsonLd(breadcrumbs)
    const faqPage = faqs.length > 0 ? buildFaqPageJsonLd(faqs) : null
    const webApplication = buildWebApplicationJsonLd({
      name: page.appSchema?.name ?? `${siteName} — ${h1}`,
      url: canonicalUrl,
      description: page.appSchema?.description ?? description,
      applicationCategory:
        page.appSchema?.applicationCategory ??
        manifest.site.applicationCategory ??
        'BusinessApplication',
      operatingSystem:
        page.appSchema?.operatingSystem ?? manifest.site.operatingSystem ?? 'Any',
      price: page.appSchema?.price ?? manifest.site.defaultPrice ?? '0',
      priceCurrency:
        page.appSchema?.priceCurrency ?? manifest.site.defaultPriceCurrency ?? 'USD',
    })

    const jsonLdBlocks: Record<string, unknown>[] = [breadcrumbList, webApplication]
    if (faqPage) {
      jsonLdBlocks.push(faqPage)
    }
    const scriptTags = jsonLdBlocks
      .map((block) => `<script type="application/ld+json">${serializeJsonLdSafe(block)}</script>`)
      .join('\n')

    const faqDetailsHtml = renderFaqDetailsHtml(faqs)
    const pageData: GeneratedPseoPageArtifact['data'] = {
      path: normalizedPath,
      slug,
      kind,
      canonicalUrl,
      title,
      description,
      h1,
      wordCount,
      locale: page.locale?.trim() || defaultLocale,
      noindex,
      ...(page.lastmod ? { lastmod: page.lastmod } : {}),
      tags: Array.isArray(page.tags) ? [...page.tags] : [],
      faqs,
      breadcrumbs,
      ...(Array.isArray(page.comparisonRows) && page.comparisonRows.length > 0
        ? { comparisonRows: page.comparisonRows.map((r) => ({ ...r })) }
        : {}),
      frontmatter: { ...(page.frontmatter ?? {}) },
    }

    const mdx = buildMdxDocument(page, pageData, faqDetailsHtml, scriptTags)
    const artifact: GeneratedPseoPageArtifact = {
      path: normalizedPath,
      slug,
      kind,
      canonicalUrl,
      title,
      description,
      h1,
      wordCount,
      noindex,
      faqDetailsHtml,
      jsonLd: {
        breadcrumbList,
        faqPage,
        webApplication,
        scriptTags,
      },
      mdx,
      data: pageData,
    }
    pages.push(artifact)

    files[`pages/${slug}.mdx`] = mdx

    if (!noindex) {
      const bucket = sectionsByKind.get(kind) ?? []
      bucket.push({ label: h1, url: canonicalUrl, description })
      sectionsByKind.set(kind, bucket)
    }
  }

  // Sitemap XML
  const sitemapEntries = pages
    .filter((p) => !p.noindex)
    .map((p) => {
      const rawPage = manifest.pages.find((mp) => normalizePagePath(mp.path) === p.path)
      const lines = ['  <url>', `    <loc>${escapeXml(p.canonicalUrl)}</loc>`]
      if (rawPage?.lastmod) {
        lines.push(`    <lastmod>${escapeXml(rawPage.lastmod)}</lastmod>`)
      }
      if (rawPage?.changefreq) {
        lines.push(`    <changefreq>${escapeXml(rawPage.changefreq)}</changefreq>`)
      }
      if (typeof rawPage?.priority === 'number' && Number.isFinite(rawPage.priority)) {
        const clamped = Math.max(0, Math.min(1, rawPage.priority))
        lines.push(`    <priority>${clamped.toFixed(1)}</priority>`)
      }
      lines.push('  </url>')
      return lines.join('\n')
    })

  const sitemapXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...sitemapEntries,
    '</urlset>',
    '',
  ].join('\n')

  // llms.txt fragment + full llms.txt
  const llmsSections: LlmsTxtSection[] = []
  const fragmentLines: string[] = []
  for (const [kind, items] of sectionsByKind.entries()) {
    const title = kindToSectionLabel(kind)
    llmsSections.push({ title, items })
    fragmentLines.push(`## ${title}`, '')
    for (const item of items) {
      const safeLabel = item.label.replace(/\]/g, '\\]')
      const safeUrl = item.url.replace(/\)/g, '%29')
      fragmentLines.push(`- [${safeLabel}](${safeUrl}): ${item.description}`)
    }
    fragmentLines.push('')
  }
  const llmsTxtFragment = `${fragmentLines.join('\n').trimEnd()}\n`
  const llmsTxt = buildLlmsTxt({
    name: siteName,
    summary: manifest.site.summary?.trim() || `${siteName} programmatic SEO & tool directory`,
    sections: llmsSections,
    sitemapUrl: options.sitemapUrl ?? `${baseUrl}/sitemap.xml`,
  })

  const astroDataManifest: GeneratedPseoArtifacts['astroDataManifest'] = {
    schemaVersion: '1.0',
    generatedAt,
    site: {
      name: siteName,
      baseUrl,
      defaultLocale,
    },
    pages: pages.map((p) => p.data),
  }

  files['sitemap.xml'] = sitemapXml
  files['llms-pseo-fragment.md'] = llmsTxtFragment
  files['llms.txt'] = llmsTxt
  files['pseo-manifest.json'] = `${JSON.stringify(astroDataManifest, null, 2)}\n`

  return {
    validation,
    sitemapXml,
    llmsTxtFragment,
    llmsTxt,
    pages,
    astroDataManifest,
    files,
  }
}
