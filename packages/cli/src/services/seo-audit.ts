import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { resolveTemplatesDir } from '../core/constants.js'

export interface SeoCheckResult {
  id: string
  passed: boolean
  severity: 'error' | 'warning' | 'info'
  message: string
  details?: Record<string, unknown>
}

export interface SeoAuditReport {
  dir: string
  passed: boolean
  total: number
  passed_count: number
  failed_count: number
  checks: SeoCheckResult[]
}

export const AI_CRAWLER_AGENTS = [
  'GPTBot',
  'OAI-SearchBot',
  'ClaudeBot',
  'PerplexityBot',
  'Google-Extended',
] as const

export type AiCrawlerAgent = (typeof AI_CRAWLER_AGENTS)[number]

export interface RobotsAiCrawlerPolicyResult {
  policy: 'explicit_allow' | 'allow_all' | 'partial_block' | 'blocked'
  allowed_all: boolean
  wildcard_blocked: boolean
  has_sitemap: boolean
  blocked: AiCrawlerAgent[]
  explicitly_allowed: AiCrawlerAgent[]
}

export function inspectRobotsAiCrawlerPolicy(content: string): RobotsAiCrawlerPolicyResult {
  const lines = content.split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim())
  const groups: Array<{ agents: string[]; allows: string[]; disallows: string[] }> = []
  let current: { agents: string[]; allows: string[]; disallows: string[] } | null = null
  let sawRuleInCurrent = false
  let hasSitemap = false

  for (const line of lines) {
    if (!line) continue
    if (/^sitemap\s*:\s*https?:\/\//i.test(line)) {
      hasSitemap = true
      continue
    }
    const uaMatch = /^user-agent\s*:\s*(.+)$/i.exec(line)
    if (uaMatch) {
      const agent = uaMatch[1].trim().toLowerCase()
      if (!current || sawRuleInCurrent) {
        current = { agents: [agent], allows: [], disallows: [] }
        groups.push(current)
        sawRuleInCurrent = false
      } else {
        current.agents.push(agent)
      }
      continue
    }
    const allowMatch = /^allow\s*:\s*(.*)$/i.exec(line)
    if (allowMatch && current) {
      sawRuleInCurrent = true
      const val = allowMatch[1].trim()
      if (val) current.allows.push(val)
      continue
    }
    const disallowMatch = /^disallow\s*:\s*(.*)$/i.exec(line)
    if (disallowMatch && current) {
      sawRuleInCurrent = true
      const val = disallowMatch[1].trim()
      if (val) current.disallows.push(val)
    }
  }

  const evaluatesBlockedRoot = (rules: { allows: string[]; disallows: string[] }): boolean => {
    const disallowsRoot = rules.disallows.some((p) => p === '/')
    if (!disallowsRoot) return false
    const allowsRoot = rules.allows.some((p) => p === '/' || p === '/*')
    return !allowsRoot
  }

  const wildcardRules = { allows: [] as string[], disallows: [] as string[] }
  for (const g of groups) {
    if (g.agents.includes('*')) {
      wildcardRules.allows.push(...g.allows)
      wildcardRules.disallows.push(...g.disallows)
    }
  }
  const wildcardBlocked = evaluatesBlockedRoot(wildcardRules)

  const blocked: AiCrawlerAgent[] = []
  const explicitlyAllowed: AiCrawlerAgent[] = []

  for (const bot of AI_CRAWLER_AGENTS) {
    const botLower = bot.toLowerCase()
    const matchedGroups = groups.filter((g) => g.agents.includes(botLower))
    if (matchedGroups.length > 0) {
      const merged = {
        allows: matchedGroups.flatMap((g) => g.allows),
        disallows: matchedGroups.flatMap((g) => g.disallows),
      }
      if (evaluatesBlockedRoot(merged)) {
        blocked.push(bot)
      } else {
        explicitlyAllowed.push(bot)
      }
    } else if (wildcardBlocked) {
      blocked.push(bot)
    }
  }

  let policy: RobotsAiCrawlerPolicyResult['policy']
  if (blocked.length === AI_CRAWLER_AGENTS.length) {
    policy = 'blocked'
  } else if (blocked.length > 0) {
    policy = 'partial_block'
  } else if (explicitlyAllowed.length > 0) {
    policy = 'explicit_allow'
  } else {
    policy = 'allow_all'
  }

  return {
    policy,
    allowed_all: blocked.length === 0,
    wildcard_blocked: wildcardBlocked,
    has_sitemap: hasSitemap,
    blocked,
    explicitly_allowed: explicitlyAllowed,
  }
}

export interface LlmsTxtAuditResult {
  valid: boolean
  is_html_fallback: boolean
  bytes: number
  heading_count: number
  link_count: number
}

export function inspectLlmsTxtContent(content: string): LlmsTxtAuditResult {
  const trimmed = content.trim()
  const bytes = Buffer.byteLength(trimmed, 'utf8')
  const isHtmlFallback = /^<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(trimmed)
  const headingCount = (trimmed.match(/^#{1,3}\s+\S+/gm) ?? []).length
  const linkCount = (trimmed.match(/\[[^\]]+\]\(https?:\/\/[^)]+\)/g) ?? []).length
  const valid =
    bytes > 0 && !isHtmlFallback && (headingCount > 0 || linkCount > 0 || trimmed.length >= 10)
  return {
    valid,
    is_html_fallback: isHtmlFallback,
    bytes,
    heading_count: headingCount,
    link_count: linkCount,
  }
}

export interface HtmlSeoGeo2026Signals {
  max_image_preview_large: boolean
  og_image: string | null
  twitter_image: string | null
  has_image_object_jsonld: boolean
  serp_thumbnail_ready: boolean
  has_answer_capsule: boolean
  has_table: boolean
  geo_answer_capsule_or_table: boolean
  hreflang_count: number
  hreflangs: string[]
  sitemap_image_count: number
  sitemap_hreflang_count: number
}

function extractMetaTagContent(html: string, attrValue: string): string | null {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const tagRe = new RegExp(
    `<meta\\b[^>]*\\b(?:property|name)\\s*=\\s*["']${escaped}["'][^>]*>`,
    'i',
  )
  const tagMatch = tagRe.exec(html)
  if (!tagMatch) return null
  const contentMatch = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tagMatch[0])
  return contentMatch?.[1]?.trim() || null
}

function jsonLdContainsImageObject(html: string): boolean {
  const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  const checkNode = (val: unknown): boolean => {
    if (Array.isArray(val)) return val.some(checkNode)
    if (!val || typeof val !== 'object') return false
    const rec = val as Record<string, unknown>
    const t = rec['@type']
    if (t === 'ImageObject' || (Array.isArray(t) && t.includes('ImageObject'))) return true
    if ('primaryImageOfPage' in rec && rec.primaryImageOfPage) return true
    return Object.values(rec).some(checkNode)
  }
  for (const m of html.matchAll(ldRe)) {
    try {
      const parsed: unknown = JSON.parse(m[1])
      if (checkNode(parsed)) return true
    } catch {
      // ignore malformed JSON-LD (reported separately)
    }
  }
  return false
}

export function inspectHtmlSeoGeo2026Signals(
  html: string,
  opts?: { robotsHeader?: string | null; sitemapXml?: string | null },
): HtmlSeoGeo2026Signals {
  const robotsTags = (html.match(/<meta\b[^>]*>/gi) ?? []).filter((tag) =>
    /\sname\s*=\s*["']?robots(?:["'\s>])/i.test(tag),
  )
  const hasMaxImagePreviewMeta = robotsTags.some((tag) =>
    /max-image-preview\s*:\s*large/i.test(/\scontent\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1] ?? ''),
  )
  const hasMaxImagePreviewHeader = /max-image-preview\s*:\s*large/i.test(opts?.robotsHeader ?? '')
  const maxImagePreviewLarge = hasMaxImagePreviewMeta || hasMaxImagePreviewHeader

  const ogImage = extractMetaTagContent(html, 'og:image')
  const twitterImage = extractMetaTagContent(html, 'twitter:image')
  const hasImageObjectJsonLd = jsonLdContainsImageObject(html)
  const serpThumbnailReady = Boolean((ogImage && twitterImage) || hasImageObjectJsonLd)

  const htmlWithoutScripts = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
  const hasAnswerCapsule =
    /\bshort\s+answer\s*:/i.test(htmlWithoutScripts) ||
    /\bclass\s*=\s*["'][^"']*\b(?:geo-capsule|answer-capsule)\b[^"']*["']/i.test(htmlWithoutScripts)
  const hasTable = /<table\b[^>]*>/i.test(htmlWithoutScripts)

  const hreflangSet = new Set<string>()
  const hreflangTagRe = /<link\b[^>]*\brel\s*=\s*["'][^"']*\balternate\b[^"']*["'][^>]*>/gi
  for (const m of html.matchAll(hreflangTagRe)) {
    const langMatch = /\bhreflang\s*=\s*["']([^"']+)["']/i.exec(m[0])
    if (langMatch?.[1]?.trim()) {
      hreflangSet.add(langMatch[1].trim().toLowerCase())
    }
  }
  const hreflangs = [...hreflangSet]

  const sitemapXml = opts?.sitemapXml ?? ''
  const sitemapImageCount = sitemapXml ? (sitemapXml.match(/<image:image\b/gi) ?? []).length : 0
  const sitemapHreflangCount = sitemapXml
    ? (sitemapXml.match(/<xhtml:link\b[^>]*\bhreflang\s*=/gi) ?? []).length
    : 0

  return {
    max_image_preview_large: maxImagePreviewLarge,
    og_image: ogImage,
    twitter_image: twitterImage,
    has_image_object_jsonld: hasImageObjectJsonLd,
    serp_thumbnail_ready: serpThumbnailReady,
    has_answer_capsule: hasAnswerCapsule,
    has_table: hasTable,
    geo_answer_capsule_or_table: hasAnswerCapsule || hasTable,
    hreflang_count: hreflangs.length,
    hreflangs,
    sitemap_image_count: sitemapImageCount,
    sitemap_hreflang_count: sitemapHreflangCount,
  }
}

function buildStaticSeoGeo2026Checks(params: {
  root: string
  combinedSource: string
  usesKitSeoHelper: boolean
  robotsCandidates: readonly string[]
  llmsCandidates: readonly string[]
  hasLlmsRoute?: boolean
  sitemapCandidates: readonly string[]
  mode?: string
}): SeoCheckResult[] {
  const out: SeoCheckResult[] = []
  const modeMeta = params.mode ? { mode: params.mode } : {}

  // 1. max_image_preview_large
  const hasMaxImagePreview =
    /max-image-preview\s*:\s*large/i.test(params.combinedSource) || params.usesKitSeoHelper
  out.push({
    id: 'seo.max_image_preview_large',
    passed: true,
    severity: hasMaxImagePreview ? 'error' : 'info',
    message: hasMaxImagePreview
      ? params.usesKitSeoHelper && !/max-image-preview\s*:\s*large/i.test(params.combinedSource)
        ? 'max-image-preview:large enabled by default via @aisaaskit/kit/seo head helper.'
        : 'Found max-image-preview:large robots directive for Google SERP large thumbnails.'
      : 'Advisory: missing max-image-preview:large in <meta name="robots"> (add index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1 for higher SERP CTR).',
    details: {
      present: hasMaxImagePreview,
      via_kit_helper: params.usesKitSeoHelper,
      ...(!hasMaxImagePreview ? { advisory: true } : {}),
      ...modeMeta,
    },
  })

  // 2. serp_thumbnail_ready (og:image + twitter:image OR ImageObject / primaryImageOfPage JSON-LD)
  const hasOgImage =
    /property\s*=\s*["']og:image["']/i.test(params.combinedSource) ||
    /\bogImage\s*:/i.test(params.combinedSource)
  const hasTwitterImage =
    /name\s*=\s*["']twitter:image["']/i.test(params.combinedSource) ||
    /\bogImage\s*:/i.test(params.combinedSource)
  const hasImageObject =
    /\bImageObject\b/.test(params.combinedSource) ||
    /\bprimaryImageOfPage\b/.test(params.combinedSource) ||
    /\b(?:buildImageObjectJsonLd|buildWebPagePrimaryImageJsonLd)\s*\(/.test(params.combinedSource)
  const serpThumbReady = (hasOgImage && hasTwitterImage) || hasImageObject
  out.push({
    id: 'seo.serp_thumbnail_ready',
    passed: true,
    severity: serpThumbReady ? 'error' : 'info',
    message: serpThumbReady
      ? 'SERP thumbnail signals detected (og:image + twitter:image and/or ImageObject/primaryImageOfPage JSON-LD).'
      : 'Advisory: SERP thumbnail signals incomplete (add both og:image + twitter:image and/or WebPage.primaryImageOfPage ImageObject JSON-LD).',
    details: {
      ready: serpThumbReady,
      og_image: hasOgImage,
      twitter_image: hasTwitterImage,
      image_object_jsonld: hasImageObject,
      ...(!serpThumbReady ? { advisory: true } : {}),
      ...modeMeta,
    },
  })

  // 3. ai_crawler_policy (when robots.txt exists)
  const robotsPath = params.robotsCandidates.find((p) => existsSync(p))
  if (robotsPath) {
    const robotsContent = readFileSync(robotsPath, 'utf8')
    const aiPolicy = inspectRobotsAiCrawlerPolicy(robotsContent)
    out.push({
      id: 'geo.ai_crawler_policy',
      passed: aiPolicy.allowed_all,
      severity: 'error',
      message: aiPolicy.allowed_all
        ? aiPolicy.policy === 'explicit_allow'
          ? `robots.txt explicitly allows AI crawlers (${aiPolicy.explicitly_allowed.join(', ')}).`
          : 'robots.txt allows mainstream AI crawlers via User-agent: * (tip: explicitly list GPTBot/OAI-SearchBot/ClaudeBot/PerplexityBot/Google-Extended).'
        : `robots.txt blocks AI crawler(s): ${aiPolicy.blocked.join(', ')}.`,
      details: {
        path: robotsPath,
        ...aiPolicy,
        ...modeMeta,
      },
    })
  }

  // 4. llms_txt_present (static file check or SSR route)
  const llmsPath = params.llmsCandidates.find((p) => existsSync(p))
  if (llmsPath) {
    const llmsContent = readFileSync(llmsPath, 'utf8')
    const llmsAudit = inspectLlmsTxtContent(llmsContent)
    out.push({
      id: 'geo.llms_txt_present',
      passed: llmsAudit.valid,
      severity: 'error',
      message: llmsAudit.valid
        ? `Valid non-empty Markdown /llms.txt found (${llmsAudit.bytes} bytes, ${llmsAudit.heading_count} headings, ${llmsAudit.link_count} links).`
        : 'Static llms.txt is empty or invalid Markdown (ensure non-empty Markdown summary & canonical links).',
      details: {
        path: llmsPath,
        source: 'static',
        ...llmsAudit,
        ...modeMeta,
      },
    })
  } else if (params.hasLlmsRoute) {
    out.push({
      id: 'geo.llms_txt_present',
      passed: true,
      severity: 'error',
      message: 'Dynamic Worker SSR route for /llms.txt detected (verify non-empty Markdown via live probe).',
      details: {
        present: true,
        source: 'worker_ssr',
        ...modeMeta,
      },
    })
  }

  // 5. geo_answer_capsule_or_table
  const hasCapsule =
    /\bshort\s+answer\s*:/i.test(params.combinedSource) ||
    /\b(?:geo-capsule|answer-capsule)\b/i.test(params.combinedSource) ||
    /<AnswerCard\b/.test(params.combinedSource)
  const hasTable =
    /<table\b/i.test(params.combinedSource) || /<ComparisonTable\b/.test(params.combinedSource)
  const geoContentReady = hasCapsule || hasTable
  out.push({
    id: 'geo.geo_answer_capsule_or_table',
    passed: true,
    severity: geoContentReady ? 'error' : 'info',
    message: geoContentReady
      ? `SSR GEO extractable content detected (${[hasCapsule && 'answer capsule', hasTable && 'comparison table'].filter(Boolean).join(' + ')}).`
      : 'Advisory: no SSR Answer Capsule ("Short answer:" / .geo-capsule / .answer-capsule) or semantic <table> found.',
    details: {
      ready: geoContentReady,
      has_answer_capsule: hasCapsule,
      has_table: hasTable,
      ...(!geoContentReady ? { advisory: true } : {}),
      ...modeMeta,
    },
  })

  // 6. image_sitemap_and_hreflang (advisory / informational check)
  const sitemapPath = params.sitemapCandidates.find((p) => existsSync(p))
  const sitemapXml = sitemapPath ? readFileSync(sitemapPath, 'utf8') : ''
  const sitemapImageCount = sitemapXml ? (sitemapXml.match(/<image:image\b/gi) ?? []).length : 0
  const sitemapHreflangCount = sitemapXml
    ? (sitemapXml.match(/<xhtml:link\b[^>]*\bhreflang\s*=/gi) ?? []).length
    : 0
  const sourceHreflangMatches =
    params.combinedSource.match(/\bhreflang\s*=\s*["'][^"']+["']/gi) ?? []
  const usesHreflangHelper = /\b(?:alternates|hreflangLinks)\s*:/.test(params.combinedSource)
  const hasImageSitemap = sitemapImageCount > 0 || /xmlns:image=/i.test(params.combinedSource)
  const hasHreflang =
    sourceHreflangMatches.length > 0 || sitemapHreflangCount > 0 || usesHreflangHelper

  out.push({
    id: 'seo.image_sitemap_and_hreflang',
    passed: true,
    severity: hasImageSitemap || hasHreflang ? 'error' : 'info',
    message:
      hasImageSitemap || hasHreflang
        ? `Image sitemap / hreflang signals detected (image:image=${sitemapImageCount}, hreflang_tags=${sourceHreflangMatches.length}, sitemap_hreflang=${sitemapHreflangCount}).`
        : 'Info: no image sitemap (<image:image>) or hreflang alternates detected yet (consider adding for visual search & multi-locale growth).',
    details: {
      advisory: true,
      has_image_sitemap: hasImageSitemap,
      sitemap_image_count: sitemapImageCount,
      has_hreflang: hasHreflang,
      source_hreflang_count: sourceHreflangMatches.length,
      sitemap_hreflang_count: sitemapHreflangCount,
      ...modeMeta,
    },
  })

  return out
}

function inspectStaticRobotsTxt(candidates: readonly string[]): SeoCheckResult | null {
  const robotsPath = candidates.find((p) => existsSync(p))
  if (!robotsPath) return null
  const content = readFileSync(robotsPath, 'utf8')
  const lines = content.split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim())
  let inWildcardAgent = false
  let blocksEntireSite = false
  const disallowedPaths: string[] = []
  let hasSitemap = false

  for (const line of lines) {
    if (!line) continue
    const uaMatch = /^user-agent\s*:\s*(.+)$/i.exec(line)
    if (uaMatch) {
      inWildcardAgent = uaMatch[1].trim() === '*'
      continue
    }
    if (/^sitemap\s*:\s*https?:\/\//i.test(line)) {
      hasSitemap = true
      continue
    }
    const disallowMatch = /^disallow\s*:\s*(.*)$/i.exec(line)
    if (disallowMatch) {
      const pathVal = disallowMatch[1].trim()
      if (pathVal) disallowedPaths.push(pathVal)
      if (inWildcardAgent && pathVal === '/') {
        blocksEntireSite = true
      }
    }
  }

  return {
    id: 'seo.robots_policy',
    passed: !blocksEntireSite,
    severity: 'error',
    message: blocksEntireSite
      ? 'robots.txt blocks entire site with "Disallow: /" under User-agent: *.'
      : hasSitemap
        ? 'robots.txt allows public crawling and declares a Sitemap directive.'
        : 'robots.txt allows public crawling (tip: add a Sitemap: https://<domain>/sitemap.xml directive).',
    details: {
      path: robotsPath,
      blocks_entire_site: blocksEntireSite,
      has_sitemap_directive: hasSitemap,
      disallowed_paths: disallowedPaths,
    },
  }
}

function walkAllFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir).sort()) {
    if (entry === 'node_modules' || entry === '.git' || entry === '.astro') continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      walkAllFiles(full, exts, out)
    } else if (exts.has(extname(entry))) {
      out.push(full)
    }
  }
  return out
}

export function extractFaqDataItems(source: string): Array<{ question: string; answer: string }> {
  const items: Array<{ question: string; answer: string }> = []
  const re =
    /question\s*:\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1[\s\S]*?answer\s*:\s*(['"`])((?:\\.|(?!\3)[\s\S])*?)\3/g
  for (const m of source.matchAll(re)) {
    items.push({
      question: m[2].replace(/\\(['"`])/g, '$1').trim(),
      answer: m[4].replace(/\\(['"`])/g, '$1').trim(),
    })
  }
  return items
}

const FAVICON_LINK_TAG_RE =
  /<link\b[^>]*\brel\s*=\s*["'][^"']*\b(?:shortcut\s+icon|icon|apple-touch-icon|mask-icon)\b[^"']*["'][^>]*>/i

function extractLinkHrefAttr(tag: string): string | null {
  const m = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)
  return m?.[1]?.trim() || null
}

export interface FontFaceDisplayAuditResult {
  font_face_count: number
  missing_font_display_count: number
  missing_families: string[]
}

/**
 * Inspects CSS / HTML sources for `@font-face { ... }` rules missing a `font-display` descriptor.
 */
export function auditFontDisplayInSources(sources: readonly string[]): FontFaceDisplayAuditResult {
  let fontFaceCount = 0
  let missingCount = 0
  const missingFamilies: string[] = []
  const fontFaceRe = /@font-face\s*\{([^}]*)\}/gi

  for (const src of sources) {
    if (!src || !src.includes('@font-face')) continue
    for (const m of src.matchAll(fontFaceRe)) {
      const block = m[1] ?? ''
      fontFaceCount++
      if (!/\bfont-display\s*:/i.test(block)) {
        missingCount++
        const famMatch = /\bfont-family\s*:\s*(['"]?)([^'";\n]+)\1/i.exec(block)
        const fam = famMatch?.[2]?.trim()
        if (fam && !missingFamilies.includes(fam)) {
          missingFamilies.push(fam)
        }
      }
    }
  }

  return {
    font_face_count: fontFaceCount,
    missing_font_display_count: missingCount,
    missing_families: missingFamilies,
  }
}

function stripAriaHiddenElements(raw: string): string {
  const openRe = /<([a-z0-9-]+)\b[^>]*\baria-hidden\s*=\s*["']true["'][^>]*>/gi
  let out = raw
  let m: RegExpExecArray | null
  while ((m = openRe.exec(out)) !== null) {
    const start = m.index
    if (m[0].endsWith('/>')) {
      out = out.slice(0, start) + ' ' + out.slice(start + m[0].length)
      openRe.lastIndex = start + 1
      continue
    }
    const tag = m[1].toLowerCase()
    const tagStepRe = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, 'gi')
    tagStepRe.lastIndex = start + m[0].length
    let depth = 1
    let endIdx = out.length
    let step: RegExpExecArray | null
    while ((step = tagStepRe.exec(out)) !== null) {
      if (step[1] === '/') {
        depth -= 1
        if (depth === 0) {
          endIdx = step.index + step[0].length
          break
        }
      } else if (!step[0].endsWith('/>')) {
        depth += 1
      }
    }
    out = out.slice(0, start) + ' ' + out.slice(endIdx)
    openRe.lastIndex = start + 1
  }
  return out
}

function stripTagsToSingleLine(raw: string): string {
  const visibleHtml = stripAriaHiddenElements(raw.replace(/<svg\b[\s\S]*?<\/svg>/gi, ' '))
  return decodeHtmlEntities(visibleHtml.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Extracts visible FAQ question texts from an HTML document:
 * - `<details><summary>...</summary>` elements
 * - `[data-faq-question]` / `[itemprop="name"]` inside Question itemscope
 * - Headings (`<h2>`, `<h3>`, `<h4>`, `<dt>`, `<button>`) inside explicit FAQ containers
 */
export function extractVisibleFaqQuestionsFromHtml(html: string): string[] {
  const withoutScripts = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<header\b[\s\S]*?<\/header>/gi, ' ')
    .replace(/<nav\b[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, ' ')
  const questions: string[] = []
  const seen = new Set<string>()
  const pushUnique = (raw: string) => {
    const text = stripTagsToSingleLine(raw)
    if (!text) return
    const key = text.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      questions.push(text)
    }
  }

  const faqOpenRe =
    /<(section|div|dl|aside)\b[^>]*(?:\bid\s*=\s*["'][^"']*faq[^"']*["']|\bclass\s*=\s*["'][^"']*\bfaq\b[^"']*["']|\baria-label(?:ledby)?\s*=\s*["'][^"']*faq[^"']*["']|\bdata-faq(?:-section)?\b)[^>]*>/gi
  const faqContainers: string[] = []
  for (const m of withoutScripts.matchAll(faqOpenRe)) {
    const tag = m[1].toLowerCase()
    const contentStart = (m.index ?? 0) + m[0].length
    const tagStepRe = new RegExp(`<(\/?)${tag}\\b[^>]*>`, "gi")
    tagStepRe.lastIndex = contentStart
    let depth = 1
    let endIdx = withoutScripts.length
    let step: RegExpExecArray | null
    while ((step = tagStepRe.exec(withoutScripts)) !== null) {
      if (step[1] === "/") {
        depth -= 1
        if (depth === 0) {
          endIdx = step.index
          break
        }
      } else if (!step[0].endsWith("/>")) {
        depth += 1
      }
    }
    faqContainers.push(withoutScripts.slice(contentStart, endIdx))
  }

  // 1. Native <details><summary>...</summary>
  // Prefer explicit FAQ container(s) when present so unrelated UI disclosures (e.g. "More categories +")
  // outside the FAQ section do not trigger false FAQPage JSON-LD drift.
  const summaryRe = /<details\b[^>]*>[\s\S]*?<summary\b[^>]*>([\s\S]*?)<\/summary>/gi
  let foundScopedSummaries = false
  for (const containerHtml of faqContainers) {
    for (const m of containerHtml.matchAll(summaryRe)) {
      foundScopedSummaries = true
      pushUnique(m[1])
    }
  }
  if (!foundScopedSummaries) {
    for (const m of withoutScripts.matchAll(summaryRe)) {
      pushUnique(m[1])
    }
  }

  // 2. Explicit [data-faq-question] elements
  const dataFaqRe = /<([a-z0-9]+)\b[^>]*\bdata-faq-question\b[^>]*>([\s\S]*?)<\/\1>/gi
  for (const m of withoutScripts.matchAll(dataFaqRe)) {
    pushUnique(m[2])
  }

  // 3. Microdata Question itemprop="name"
  const microdataRe =
    /itemtype\s*=\s*["']https?:\/\/schema\.org\/Question["'][^>]*>[\s\S]*?itemprop\s*=\s*["']name["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/gi
  for (const m of withoutScripts.matchAll(microdataRe)) {
    pushUnique(m[1])
  }

  // 4. Headings / <dt> inside explicit FAQ sections (id="faq" / class="...faq...")
  if (questions.length === 0) {
    for (const inner of faqContainers) {
      const itemRe = /<(?:h3|h4|dt)\b[^>]*>([\s\S]*?)<\/(?:h3|h4|dt)>/gi
      for (const itemMatch of inner.matchAll(itemRe)) {
        const text = stripTagsToSingleLine(itemMatch[1])
        if (text && !/^(?:faq|frequently asked questions)$/i.test(text)) {
          pushUnique(text)
        }
      }
    }
  }

  return questions
}

function buildFaviconStaticCheck(htmlSources: readonly string[], mode?: string): SeoCheckResult {
  const combined = htmlSources.join('\n')
  const match = FAVICON_LINK_TAG_RE.exec(combined)
  const href = match ? extractLinkHrefAttr(match[0]) : null
  const present = Boolean(match)
  return {
    id: 'seo.favicon',
    passed: true,
    severity: present ? 'error' : 'warning',
    message: present
      ? `Favicon <link rel="icon"> found${href ? ` (${href})` : ''}.`
      : 'Warning: missing <link rel="icon"> favicon tag in HTML shell/layout.',
    details: {
      present,
      ...(href ? { href } : {}),
      ...(!present ? { warning: true } : {}),
      ...(mode ? { mode } : {}),
    },
  }
}

function buildFontDisplayStaticCheck(styleSources: readonly string[], mode?: string): SeoCheckResult {
  const audit = auditFontDisplayInSources(styleSources)
  const hasMissing = audit.missing_font_display_count > 0
  return {
    id: 'seo.font_display',
    passed: true,
    severity: hasMissing ? 'warning' : 'error',
    message: hasMissing
      ? `Warning: ${audit.missing_font_display_count} custom @font-face rule(s) missing font-display (use font-display: swap or optional to prevent FOIT/CLS).`
      : audit.font_face_count > 0
        ? `All ${audit.font_face_count} custom @font-face rule(s) declare font-display.`
        : 'No custom @font-face rules missing font-display.',
    details: {
      ...audit,
      ...(hasMissing ? { warning: true } : {}),
      ...(mode ? { mode } : {}),
    },
  }
}

const PLACEHOLDER_OG_ASSET_RE = /\/?preview-placeholder\.svg\b/i

export function isTemplateScaffoldDir(projectDir: string): boolean {
  const norm = resolve(projectDir).replace(/\\/g, '/').replace(/\/+$/, '')
  if (basename(dirname(norm)) === 'templates') {
    return true
  }
  try {
    const templatesRoot = resolve(resolveTemplatesDir()).replace(/\\/g, '/').replace(/\/+$/, '')
    if (norm === templatesRoot || norm.startsWith(`${templatesRoot}/`)) {
      return true
    }
  } catch {
    // ignore template root resolution errors
  }
  return false
}

function buildNoPlaceholderOgCheck(
  root: string,
  extraFilePaths: readonly string[] = [],
  mode?: string,
): SeoCheckResult {
  const modeMeta = mode ? { mode } : {}
  if (isTemplateScaffoldDir(root)) {
    return {
      id: 'seo.no_placeholder_og',
      passed: true,
      severity: 'error',
      message: 'Skipped placeholder OG guard on scaffold template directory.',
      details: { skipped_template_dir: true, offending_files: [], ...modeMeta },
    }
  }

  const filesToScan = Array.from(
    new Set([
      resolve(root, 'index.html'),
      resolve(root, 'server', 'index.ts'),
      ...extraFilePaths.map((p) => resolve(p)),
    ]),
  )
  const offendingFiles: string[] = []
  const pushOffender = (absPath: string) => {
    const rel = relative(root, absPath).replace(/\\/g, '/')
    if (!offendingFiles.includes(rel)) {
      offendingFiles.push(rel)
    }
  }

  for (const absPath of filesToScan) {
    if (!existsSync(absPath)) continue
    try {
      const content = readFileSync(absPath, 'utf8').replace(/<!--[\s\S]*?-->/g, '')
      if (PLACEHOLDER_OG_ASSET_RE.test(content)) {
        pushOffender(absPath)
      }
    } catch {
      // ignore unreadable file
    }
  }

  for (const relAsset of [
    'public/preview-placeholder.svg',
    'web/public/preview-placeholder.svg',
    'worker/public/preview-placeholder.svg',
  ]) {
    const absAsset = resolve(root, relAsset)
    if (existsSync(absAsset)) {
      pushOffender(absAsset)
    }
  }

  const passed = offendingFiles.length === 0
  return {
    id: 'seo.no_placeholder_og',
    passed,
    severity: 'error',
    message: passed
      ? 'No /preview-placeholder.svg placeholder OG asset referenced.'
      : `Placeholder OG asset "/preview-placeholder.svg" detected in ${offendingFiles.join(', ')} — replace /preview-placeholder.svg with a bespoke 1200x630 OG image.`,
    details: {
      offending_files: offendingFiles,
      ...modeMeta,
    },
  }
}

const KIT_SEO_HEAD_HELPER_RE =
  /\b(?:renderPageHeadHtml|buildPageHeadMeta|buildSeoHead|buildPageSeoHead)\s*\(/

function isSsrPlaceholderValue(raw: string): boolean {
  const trimmed = raw.trim()
  return (
    /^__[A-Z0-9_]+__$/.test(trimmed) ||
    /^\{\{[\s\S]*\}\}$/.test(trimmed) ||
    /^\$\{[\s\S]*\}$/.test(trimmed)
  )
}

/**
 * Extracts a concrete page `<title>` literal from SEO-specific blocks (SEO helper calls,
 * `*SEO*` / `*META*` config objects, `<BaseLayout title="...">`, or top-level frontmatter
 * `const title = '...'`), avoiding grabbing arbitrary TypeScript `title:` strings from cards or arrays.
 */
function extractSeoTitleLiteral(sources: {
  entryHtml?: string
  frontmatter?: string
  seoHelperSources: string[]
  metaFiles: Array<{ file: string; content: string }>
}): string | null {
  // 1. Static HTML <title>...</title> on entry page (excluding dynamic expressions)
  if (sources.entryHtml) {
    const htmlTitleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(sources.entryHtml)
    const rawHtmlTitle = (htmlTitleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim()
    if (
      rawHtmlTitle.length > 0 &&
      !isSsrPlaceholderValue(rawHtmlTitle) &&
      !/^\{[\s\S]*\}$/.test(rawHtmlTitle) &&
      !rawHtmlTitle.includes('${')
    ) {
      return rawHtmlTitle
    }
  }

  // 2. Explicit @aisaaskit/kit/seo helper call arguments: buildPageHeadMeta({ title: '...' }) etc.
  const helperBlockRe =
    /\b(?:renderPageHeadHtml|buildPageHeadMeta|buildSeoHead|buildPageSeoHead)\s*\(\s*\{((?:\{\{[A-Z0-9_]+\}\}|[^}]){0,800})\}/g
  for (const src of sources.seoHelperSources) {
    for (const m of src.matchAll(helperBlockRe)) {
      const titleHit = /\btitle\s*:\s*(['"])([^'"\n$]+)\1/.exec(m[1])
      const candidate = titleHit?.[2]?.trim()
      if (candidate && !isSsrPlaceholderValue(candidate)) {
        return candidate
      }
    }
  }

  // 3. Static <BaseLayout ... title="..."> or <Layout ... title="..."> attribute on entry page
  if (sources.entryHtml) {
    const layoutAttrMatch = /<(?:BaseLayout|Layout|PageLayout)\b[^>]*\btitle\s*=\s*(['"])([^'"{}$]+)\1/.exec(
      sources.entryHtml,
    )
    if (layoutAttrMatch?.[2]?.trim()) {
      return layoutAttrMatch[2].trim()
    }
  }

  // 4. Entry frontmatter `const title = '...'` / `let title = '...'`
  if (sources.frontmatter) {
    const varTitleMatch = /\b(?:const|let)\s+(?:pageTitle|seoTitle|title)\s*=\s*(['"])([^'"\n$]+)\1/.exec(
      sources.frontmatter,
    )
    if (varTitleMatch?.[2]?.trim() && !isSsrPlaceholderValue(varTitleMatch[2].trim())) {
      return varTitleMatch[2].trim()
    }
  }

  // 5. Dedicated SEO / META constant objects (e.g. LANDING_META, HOME_SEO, PAGE_META, SEO_CONFIG)
  const metaObjRe =
    /\b(?:LANDING_META|HOME_SEO|PAGE_META|SITE_META|SEO_META|SEO_CONFIG|HOME_META|DEFAULT_SEO)\s*=\s*\{((?:\{\{[A-Z0-9_]+\}\}|[^}]){0,800})\}/g
  for (const mf of sources.metaFiles) {
    for (const m of mf.content.matchAll(metaObjRe)) {
      const titleHit = /\btitle\s*:\s*(['"])([^'"\n$]+)\1/.exec(m[1])
      const candidate = titleHit?.[2]?.trim()
      if (candidate && !isSsrPlaceholderValue(candidate)) {
        return candidate
      }
    }
  }

  // 6. Dedicated seo*.ts / meta*.ts files (top-level `title:` property)
  for (const mf of sources.metaFiles) {
    if (/(?:^|[/\\])(?:seo|meta)[^/\\]*\.[jt]sx?$/i.test(mf.file)) {
      const titleHit = /\btitle\s*[:=]\s*(['"])([^'"{}$\n]+)\1/.exec(mf.content)
      if (titleHit?.[2]?.trim()) {
        return titleHit[2].trim()
      }
    }
  }

  return null
}

function tryAuditWorkerSsrSeoGeo(root: string): SeoAuditReport | null {
  const entryCandidates = [
    resolve(root, 'worker', 'public', 'pages', 'home.html'),
    resolve(root, 'worker', 'public', 'index.html'),
    resolve(root, 'public', 'index.html'),
    resolve(root, 'dist', 'index.html'),
    resolve(root, 'index.html'),
  ]
  const entryTemplatePath = entryCandidates.find((p) => existsSync(p)) ?? null

  const primaryWorkerModules = [
    resolve(root, 'worker', 'src', 'seo_geo.ts'),
    resolve(root, 'worker', 'src', 'index.ts'),
    resolve(root, 'src', 'index.ts'),
  ].filter((p) => existsSync(p))

  const extraWorkerFiles = walkAllFiles(resolve(root, 'worker', 'src'), new Set(['.ts', '.tsx', '.js', '.mjs']))
  const workerModulePaths = Array.from(new Set([...primaryWorkerModules, ...extraWorkerFiles]))

  if (!entryTemplatePath && workerModulePaths.length === 0) {
    return null
  }

  const checks: SeoCheckResult[] = []
  const entryContent = entryTemplatePath ? readFileSync(entryTemplatePath, 'utf8') : ''
  const workerSources = workerModulePaths.map((file) => ({
    file,
    content: readFileSync(file, 'utf8'),
  }))
  const combinedWorkerSource = workerSources.map((s) => s.content).join('\n')
  const combinedAll = `${entryContent}\n${combinedWorkerSource}`

  // 1. Single H1 check (treat SSR placeholders like __SEO_H1__ as present H1)
  const h1TagMatches = (entryContent || combinedWorkerSource).match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) ?? []
  const hasBareH1Placeholder =
    h1TagMatches.length === 0 && /__SEO_H1__|__H1__|<!--\s*SEO_H1\s*-->/.test(entryContent)
  const h1Count = h1TagMatches.length > 0 ? h1TagMatches.length : hasBareH1Placeholder ? 1 : 0
  const h1NonEmpty =
    hasBareH1Placeholder ||
    h1TagMatches.every((tag) => tag.replace(/<[^>]+>/g, '').trim().length > 0)
  const h1Passed = h1Count === 1 && h1NonEmpty
  checks.push({
    id: 'seo.h1_single',
    passed: h1Passed,
    severity: 'error',
    message: h1Passed
      ? hasBareH1Placeholder
        ? 'Worker SSR entry template defines a single SSR H1 placeholder.'
        : 'Worker SSR entry template contains exactly one <h1>.'
      : `Expected exactly 1 non-empty <h1> on Worker SSR entry page, found ${h1Count}.`,
    details: { h1_count: h1Count, mode: 'worker_ssr' },
  })

  // 2. Canonical check in template or Worker SSR helper
  const hasCanonical =
    /rel\s*=\s*["']canonical["']/.test(combinedAll) ||
    KIT_SEO_HEAD_HELPER_RE.test(combinedWorkerSource)
  checks.push({
    id: 'seo.canonical',
    passed: hasCanonical,
    severity: 'error',
    message: hasCanonical
      ? 'Canonical <link rel="canonical"> (or SSR head helper) found in Worker template/source.'
      : 'Missing <link rel="canonical"> in Worker HTML template and SSR modules.',
    details: { mode: 'worker_ssr' },
  })

  // 3. Title budget <= 60 chars (supports concrete HTML <title>, SEO helper literals, or dynamic SSR injection)
  const htmlTitleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(entryContent)
  const rawHtmlTitle = (htmlTitleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim()
  const usesTitlePlaceholder =
    (rawHtmlTitle.length > 0 && isSsrPlaceholderValue(rawHtmlTitle)) ||
    /__SEO_TITLE__|__SEO_HEAD__/.test(entryContent)

  if (rawHtmlTitle.length > 0 && !isSsrPlaceholderValue(rawHtmlTitle)) {
    const titleValid = rawHtmlTitle.length <= 60
    checks.push({
      id: 'seo.title_budget',
      passed: titleValid,
      severity: 'error',
      message: titleValid
        ? `Title "${rawHtmlTitle}" is within 60-character budget (${rawHtmlTitle.length} chars).`
        : `Title exceeds 60-character budget (length=${rawHtmlTitle.length}).`,
      details: { title: rawHtmlTitle, length: rawHtmlTitle.length, max: 60, mode: 'worker_ssr' },
    })
  } else {
    // Extract title ONLY from SEO helper calls, *SEO*/*META* objects, or seo*.ts files
    const ssrTitle =
      extractSeoTitleLiteral({
        seoHelperSources: workerSources.map((s) => s.content),
        metaFiles: workerSources,
      }) ?? ''
    if (ssrTitle.length > 0) {
      const titleValid = ssrTitle.length <= 60
      checks.push({
        id: 'seo.title_budget',
        passed: titleValid,
        severity: 'error',
        message: titleValid
          ? `SSR title "${ssrTitle}" is within 60-character budget (${ssrTitle.length} chars).`
          : `SSR title exceeds 60-character budget (length=${ssrTitle.length}).`,
        details: { title: ssrTitle, length: ssrTitle.length, max: 60, mode: 'worker_ssr' },
      })
    } else if (
      usesTitlePlaceholder ||
      /<title\b/i.test(combinedWorkerSource) ||
      KIT_SEO_HEAD_HELPER_RE.test(combinedWorkerSource)
    ) {
      checks.push({
        id: 'seo.title_budget',
        passed: true,
        severity: 'error',
        message: 'Title is injected dynamically by Worker SSR (verify concrete rendered length <= 60 via qa smoke).',
        details: { title: rawHtmlTitle || null, max: 60, mode: 'worker_ssr_dynamic' },
      })
    } else {
      checks.push({
        id: 'seo.title_budget',
        passed: false,
        severity: 'error',
        message: 'Missing <title> tag or SSR title injection in Worker template/source.',
        details: { title: '', length: 0, max: 60, mode: 'worker_ssr' },
      })
    }
  }

  // 4. Meta description check (template tag, SSR placeholder, or SSR helper)
  const hasMetaDescTag =
    /<meta\b[^>]*name\s*=\s*["']description["'][^>]*>/i.test(combinedAll) ||
    /__SEO_DESC(?:RIPTION)?__|__SEO_HEAD__/.test(entryContent) ||
    KIT_SEO_HEAD_HELPER_RE.test(combinedWorkerSource)
  checks.push({
    id: 'seo.meta_description',
    passed: hasMetaDescTag,
    severity: 'error',
    message: hasMetaDescTag
      ? 'Meta description tag (or Worker SSR injection) found.'
      : 'Missing <meta name="description"> in Worker template and SSR modules.',
    details: { mode: 'worker_ssr' },
  })

  // 5. Discovery files (static in public/ or worker/public/, OR handled by Worker SSR routes)
  const staticDirs = [resolve(root, 'public'), resolve(root, 'worker', 'public')]
  const hasStatic = (name: string) => staticDirs.some((d) => existsSync(resolve(d, name)))
  const hasRobotsStatic = hasStatic('robots.txt')
  const hasLlmsStatic = hasStatic('llms.txt')
  const hasSitemapStatic = hasStatic('sitemap.xml')
  const hasRobotsRoute = /["'/]robots\.txt\b/.test(combinedWorkerSource)
  const hasLlmsRoute = /["'/]llms\.txt\b/.test(combinedWorkerSource)
  const hasSitemapRoute = /["'/]sitemap\.xml\b/.test(combinedWorkerSource)
  const hasRobots = hasRobotsStatic || hasRobotsRoute
  const hasLlms = hasLlmsStatic || hasLlmsRoute
  const hasSitemap = hasSitemapStatic || hasSitemapRoute

  checks.push({
    id: 'geo.discovery_files',
    passed: hasRobots && hasLlms && hasSitemap,
    severity: 'error',
    message:
      hasRobots && hasLlms && hasSitemap
        ? 'Found robots.txt, llms.txt, and sitemap.xml (static or Worker SSR routes).'
        : `Missing discovery file(s) or Worker SSR route(s): ${[
            !hasRobots && 'robots.txt',
            !hasLlms && 'llms.txt',
            !hasSitemap && 'sitemap.xml',
          ]
            .filter(Boolean)
            .join(', ')}.`,
    details: {
      robots: hasRobots,
      llms: hasLlms,
      sitemap: hasSitemap,
      robots_source: hasRobotsStatic ? 'static' : hasRobotsRoute ? 'worker_ssr' : 'missing',
      llms_source: hasLlmsStatic ? 'static' : hasLlmsRoute ? 'worker_ssr' : 'missing',
      sitemap_source: hasSitemapStatic ? 'static' : hasSitemapRoute ? 'worker_ssr' : 'missing',
      mode: 'worker_ssr',
    },
  })

  const workerRobotsCheck = inspectStaticRobotsTxt(staticDirs.map((d) => resolve(d, 'robots.txt')))
  if (workerRobotsCheck) {
    checks.push(workerRobotsCheck)
  }

  // 6. JSON-LD structured data in HTML template or Worker SSR source
  const hasJsonLd =
    /application\/ld\+json/i.test(combinedAll) ||
    /\b(?:buildWebApplicationJsonLd|buildFaqPageJsonLd|buildHowToJsonLd|buildBreadcrumbListJsonLd)\s*\(/.test(
      combinedWorkerSource,
    ) ||
    (/\brenderPageHeadHtml\s*\(/.test(combinedWorkerSource) && /\bjsonLd\b/.test(combinedWorkerSource))
  checks.push({
    id: 'geo.json_ld',
    passed: hasJsonLd,
    severity: 'error',
    message: hasJsonLd
      ? 'JSON-LD structured data (application/ld+json) found in Worker template/SSR source.'
      : 'Missing JSON-LD structured data (application/ld+json) in Worker template and SSR modules.',
    details: { mode: 'worker_ssr' },
  })

  // 7. Zero literal `undefined` leakage in HTML templates
  const htmlFiles = Array.from(
    new Set([
      ...(entryTemplatePath ? [entryTemplatePath] : []),
      ...walkAllFiles(resolve(root, 'worker', 'public', 'pages'), new Set(['.html'])),
    ]),
  )
  const undefinedLeaks: string[] = []
  for (const hf of htmlFiles) {
    const html = readFileSync(hf, 'utf8')
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(/<pre\b[\s\S]*?<\/pre>/gi, '')
      .replace(/<code\b[\s\S]*?<\/code>/gi, '')
    if (/>[^<{]*\bundefined\b[^<}]*</i.test(html) || /["']undefined["']/.test(html)) {
      undefinedLeaks.push(hf)
    }
  }
  checks.push({
    id: 'seo.zero_undefined_leak',
    passed: undefinedLeaks.length === 0,
    severity: 'error',
    message:
      undefinedLeaks.length === 0
        ? 'Zero literal "undefined" template leakage detected.'
        : `Literal "undefined" found in template markup: ${undefinedLeaks.join(', ')}.`,
    details: { leaking_files: undefinedLeaks, mode: 'worker_ssr' },
  })

  // 8. Zero login wall on public entry template
  const hasLoginWall =
    entryContent.length > 0 &&
    /(?:requireAuth\s*\(|redirect\s*\(\s*['"]\/login|Sign in to use this tool)/i.test(entryContent)
  checks.push({
    id: 'geo.zero_login_wall',
    passed: !hasLoginWall,
    severity: 'error',
    message: !hasLoginWall
      ? 'Public entry page has no blocking login wall.'
      : 'Blocking login wall detected on public entry page.',
    details: { mode: 'worker_ssr' },
  })

  // 9. Favicon <link rel="icon"> check
  checks.push(buildFaviconStaticCheck([entryContent, combinedWorkerSource], 'worker_ssr'))

  // 10. Custom @font-face font-display check
  const workerCssFiles = [
    ...walkAllFiles(resolve(root, 'worker', 'public'), new Set(['.css', '.html'])),
    ...walkAllFiles(resolve(root, 'public'), new Set(['.css'])),
  ]
  checks.push(
    buildFontDisplayStaticCheck(
      [entryContent, combinedWorkerSource, ...workerCssFiles.map((f) => readFileSync(f, 'utf8'))],
      'worker_ssr',
    ),
  )

  // 11. Placeholder OG asset guard (non-template apps must not ship /preview-placeholder.svg)
  checks.push(
    buildNoPlaceholderOgCheck(
      root,
      [
        ...(entryTemplatePath ? [entryTemplatePath] : []),
        ...primaryWorkerModules,
      ],
      'worker_ssr',
    ),
  )

  // 12. 2025-2026 SEO/GEO structured gates
  checks.push(
    ...buildStaticSeoGeo2026Checks({
      root,
      combinedSource: combinedAll,
      usesKitSeoHelper: KIT_SEO_HEAD_HELPER_RE.test(combinedWorkerSource),
      robotsCandidates: staticDirs.map((d) => resolve(d, 'robots.txt')),
      llmsCandidates: staticDirs.map((d) => resolve(d, 'llms.txt')),
      hasLlmsRoute: hasLlmsRoute,
      sitemapCandidates: staticDirs.map((d) => resolve(d, 'sitemap.xml')),
      mode: 'worker_ssr',
    }),
  )

  const passedCount = checks.filter((c) => c.passed).length
  const failedCount = checks.length - passedCount
  return {
    dir: root,
    passed: failedCount === 0,
    total: checks.length,
    passed_count: passedCount,
    failed_count: failedCount,
    checks,
  }
}

export function auditProjectSeoGeo(projectDir: string): SeoAuditReport {
  const root = resolve(projectDir)

  // Preserve 100% of existing Astro (web/src/pages or src/pages) checks;
  // fall back to Worker SSR / static HTML discovery mode when neither exists.
  const hasAstroPagesDir =
    existsSync(resolve(root, 'web', 'src', 'pages')) || existsSync(resolve(root, 'src', 'pages'))
  if (!hasAstroPagesDir) {
    const workerReport = tryAuditWorkerSsrSeoGeo(root)
    if (workerReport) return workerReport
  }

  const checks: SeoCheckResult[] = []

  const webSrcDir = existsSync(resolve(root, 'web', 'src'))
    ? resolve(root, 'web', 'src')
    : existsSync(resolve(root, 'src', 'pages'))
      ? resolve(root, 'src')
      : existsSync(resolve(root, 'site'))
        ? resolve(root, 'site')
        : resolve(root, 'src')
  const pagesDir = resolve(webSrcDir, 'pages')
  const componentsDir = resolve(webSrcDir, 'components')
  const layoutsDir = resolve(webSrcDir, 'layouts')
  const publicDir = existsSync(resolve(root, 'public'))
    ? resolve(root, 'public')
    : resolve(root, 'web', 'public')

  const pageFiles = walkAllFiles(pagesDir, new Set(['.astro', '.html', '.tsx']))
  const componentFiles = walkAllFiles(componentsDir, new Set(['.astro', '.tsx', '.jsx']))
  const layoutFiles = walkAllFiles(layoutsDir, new Set(['.astro', '.tsx']))
  const dataFiles = walkAllFiles(resolve(webSrcDir, 'data'), new Set(['.ts', '.json', '.js']))

  const allPagesText = pageFiles.map((f) => ({ file: f, content: readFileSync(f, 'utf8') }))
  const allComponentsText = componentFiles.map((f) => ({ file: f, content: readFileSync(f, 'utf8') }))
  const allLayoutsText = layoutFiles.map((f) => ({ file: f, content: readFileSync(f, 'utf8') }))
  const allDataText = dataFiles.map((f) => ({ file: f, content: readFileSync(f, 'utf8') }))

  const entryPage =
    allPagesText.find((p) =>
      p.file === resolve(pagesDir, 'HomePage.tsx') ||
      p.file === resolve(pagesDir, 'index.tsx') ||
      p.file === resolve(pagesDir, 'index.astro') ||
      p.file === resolve(pagesDir, 'index.html'),
    ) ??
    allPagesText.find((p) => /[/\\](?:HomePage|index)\.(astro|html|tsx)$/.test(p.file)) ??
    allPagesText[0]

  const rootIndexHtmlPath = resolve(root, 'index.html')
  const rootIndexHtml = existsSync(rootIndexHtmlPath) ? readFileSync(rootIndexHtmlPath, 'utf8') : ''
  const serverIndexPath = resolve(root, 'server', 'index.ts')
  const serverIndexText = existsSync(serverIndexPath) ? readFileSync(serverIndexPath, 'utf8') : ''

  // 1. Entry page & single H1 check
  if (!entryPage) {
    checks.push({
      id: 'seo.h1_single',
      passed: false,
      severity: 'error',
      message: 'No public entry page found under web/src/pages, src/pages, or site/pages.',
    })
  } else {
    const h1Matches = entryPage.content.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) ?? []
    checks.push({
      id: 'seo.h1_single',
      passed: h1Matches.length === 1,
      severity: 'error',
      message:
        h1Matches.length === 1
          ? 'Public entry page contains exactly one <h1>.'
          : `Expected exactly 1 <h1> on entry page, found ${h1Matches.length}.`,
      details: { h1_count: h1Matches.length },
    })
  }

  // 2. Title budget <= 60 chars & canonical in layout/page
  const libFiles = walkAllFiles(resolve(webSrcDir, 'lib'), new Set(['.ts', '.js', '.tsx']))
  const allLibText = libFiles.map((f) => ({ file: f, content: readFileSync(f, 'utf8') }))
  const layoutAndEntry = [
    ...allLayoutsText.map((x) => x.content),
    ...(entryPage ? [entryPage.content] : []),
    ...(rootIndexHtml ? [rootIndexHtml] : []),
    ...(serverIndexText ? [serverIndexText] : []),
  ].join('\n')
  const layoutEntryAndLib = [
    ...allLayoutsText.map((x) => x.content),
    ...(entryPage ? [entryPage.content] : []),
    ...allLibText.map((x) => x.content),
    ...(rootIndexHtml ? [rootIndexHtml] : []),
    ...(serverIndexText ? [serverIndexText] : []),
  ].join('\n')
  const usesKitSeoHelper = KIT_SEO_HEAD_HELPER_RE.test(layoutEntryAndLib)
  const hasCanonical = /rel\s*=\s*["']canonical["']/.test(layoutAndEntry) || usesKitSeoHelper
  checks.push({
    id: 'seo.canonical',
    passed: hasCanonical,
    severity: 'error',
    message: hasCanonical
      ? usesKitSeoHelper && !/rel\s*=\s*["']canonical["']/.test(layoutAndEntry)
        ? 'Canonical tag emitted via @aisaaskit/kit/seo helper (renderPageHeadHtml/buildPageHeadMeta/buildSeoHead).'
        : 'Canonical <link rel="canonical"> found in layout/page.'
      : 'Missing <link rel="canonical"> in layout/page.',
  })

  // Extract concrete page title from <title>, SEO helper calls, layout props, entry frontmatter, or *META*/*SEO* objects
  const entryFrontmatter = entryPage
    ? (/^---([\s\S]*?)---/.exec(entryPage.content)?.[1] ?? '')
    : ''
  const entryMarkup = entryPage
    ? entryPage.content.replace(/^---[\s\S]*?---/, '')
    : ''
  const extractedTitle = extractSeoTitleLiteral({
    entryHtml: entryMarkup || rootIndexHtml,
    frontmatter: entryFrontmatter,
    seoHelperSources: [
      ...(entryPage ? [entryPage.content] : []),
      ...(rootIndexHtml ? [rootIndexHtml] : []),
      ...(serverIndexText ? [serverIndexText] : []),
      ...allLayoutsText.map((x) => x.content),
      ...allLibText.map((x) => x.content),
      ...allDataText.map((x) => x.content),
    ],
    metaFiles: [
      ...(entryPage ? [entryPage] : []),
      ...(rootIndexHtml ? [{ file: rootIndexHtmlPath, content: rootIndexHtml }] : []),
      ...(serverIndexText ? [{ file: serverIndexPath, content: serverIndexText }] : []),
      ...allDataText,
      ...allLibText,
    ],
  })
  const titleText = extractedTitle ?? ''
  if (titleText.length > 0) {
    const titleValid = titleText.length <= 60
    checks.push({
      id: 'seo.title_budget',
      passed: titleValid,
      severity: 'error',
      message: titleValid
        ? `Title "${titleText}" is within 60-character budget (${titleText.length} chars).`
        : `Title exceeds 60-character budget (length=${titleText.length}).`,
      details: { title: titleText, length: titleText.length, max: 60 },
    })
  } else if (usesKitSeoHelper) {
    checks.push({
      id: 'seo.title_budget',
      passed: true,
      severity: 'error',
      message: 'Title is generated dynamically via @aisaaskit/kit/seo helper (verify concrete rendered length <= 60 via qa smoke).',
      details: { title: null, max: 60, mode: 'kit_seo_dynamic' },
    })
  } else {
    checks.push({
      id: 'seo.title_budget',
      passed: false,
      severity: 'error',
      message: 'Title missing or exceeds 60-character budget (length=0).',
      details: { title: '', length: 0, max: 60 },
    })
  }

  // 3. Discovery files: robots.txt, llms.txt, sitemap.xml
  const hasDiscoveryFile = (fileName: string): boolean =>
    existsSync(resolve(publicDir, fileName)) ||
    existsSync(resolve(pagesDir, `${fileName}.js`)) ||
    existsSync(resolve(pagesDir, `${fileName}.ts`)) ||
    existsSync(resolve(pagesDir, `${fileName}.mjs`)) ||
    existsSync(resolve(root, 'dist', fileName)) ||
    existsSync(resolve(root, 'web', 'dist', fileName))

  const hasRobots = hasDiscoveryFile('robots.txt')
  const hasLlms = hasDiscoveryFile('llms.txt')
  const hasSitemap = hasDiscoveryFile('sitemap.xml')
  checks.push({
    id: 'geo.discovery_files',
    passed: hasRobots && hasLlms && hasSitemap,
    severity: 'error',
    message:
      hasRobots && hasLlms && hasSitemap
        ? 'Found robots.txt, llms.txt, and sitemap.xml.'
        : `Missing discovery file(s): ${[
            !hasRobots && 'robots.txt',
            !hasLlms && 'llms.txt',
            !hasSitemap && 'sitemap.xml',
          ]
            .filter(Boolean)
            .join(', ')}.`,
    details: { robots: hasRobots, llms: hasLlms, sitemap: hasSitemap },
  })

  const astroRobotsCheck = inspectStaticRobotsTxt([
    resolve(publicDir, 'robots.txt'),
    resolve(root, 'dist', 'robots.txt'),
    resolve(root, 'web', 'dist', 'robots.txt'),
  ])
  if (astroRobotsCheck) {
    checks.push(astroRobotsCheck)
  }

  // 4. AnswerCard present & rendered on entry page
  const answerCardComp = allComponentsText.find((c) => /AnswerCard\.(astro|tsx)$/.test(c.file))
  const answerCardUsed = Boolean(entryPage && /<AnswerCard\b/.test(entryPage.content))
  checks.push({
    id: 'geo.answer_card',
    passed: Boolean(answerCardComp) && answerCardUsed,
    severity: 'error',
    message:
      answerCardComp && answerCardUsed
        ? 'AnswerCard component exists and is rendered on public entry page.'
        : 'AnswerCard component missing or not rendered on entry page.',
  })

  // 5. ComparisonTable semantic <table>
  const compTableComp = allComponentsText.find((c) => /ComparisonTable\.(astro|tsx)$/.test(c.file))
  const compTableSemantic = Boolean(
    compTableComp && /<table\b/.test(compTableComp.content) && /<thead\b/.test(compTableComp.content),
  )
  const compTableUsed = Boolean(entryPage && /<ComparisonTable\b/.test(entryPage.content))
  checks.push({
    id: 'geo.comparison_table',
    passed: compTableSemantic && compTableUsed,
    severity: 'error',
    message:
      compTableSemantic && compTableUsed
        ? 'ComparisonTable uses semantic <table>/<thead> and is rendered on entry page.'
        : 'ComparisonTable missing, non-semantic, or not rendered on entry page.',
  })

  // 6. FaqAccordion: native <details> + FAQPage JSON-LD parity from SAME data array
  const faqComp = allComponentsText.find((c) => /FaqAccordion\.(astro|tsx)$/.test(c.file))
  const faqHasDetails = Boolean(
    faqComp && /<details\b/.test(faqComp.content) && /<summary\b/.test(faqComp.content),
  )
  const usesKitFaqBuilder = Boolean(faqComp && /\bbuildFaqPageJsonLd\s*\(/.test(faqComp.content))
  const faqHasJsonLd = Boolean(
    faqComp &&
      /application\/ld\+json/.test(faqComp.content) &&
      (usesKitFaqBuilder ||
        (/FAQPage/.test(faqComp.content) &&
          /mainEntity/.test(faqComp.content) &&
          /acceptedAnswer/.test(faqComp.content))),
  )
  // Verify same items array drives both visible <details> and JSON-LD (either both map over `items` or `buildFaqPageJsonLd` consumes `items`)
  const faqSameSource = Boolean(
    faqComp &&
      (usesKitFaqBuilder
        ? (faqComp.content.match(/\bitems\.map\s*\(/g)?.length ?? 0) >= 1
        : (faqComp.content.match(/\bitems\.map\s*\(/g)?.length ?? 0) >= 2) &&
      /item\.question/.test(faqComp.content) &&
      /item\.answer/.test(faqComp.content),
  )
  const faqDataItems = extractFaqDataItems(
    [...allDataText, ...(entryPage ? [entryPage] : [])].map((x) => x.content).join('\n'),
  )
  const faqUsed = Boolean(entryPage && /<FaqAccordion\b/.test(entryPage.content))
  const faqParityOk =
    Boolean(faqComp) && faqHasDetails && faqHasJsonLd && faqSameSource && faqUsed && faqDataItems.length >= 2

  checks.push({
    id: 'geo.faq_jsonld_parity',
    passed: faqParityOk,
    severity: 'error',
    message: faqParityOk
      ? `FaqAccordion renders native <details> and FAQPage JSON-LD from the same data array (${faqDataItems.length} FAQ items).`
      : 'FaqAccordion missing native <details>, FAQPage JSON-LD, shared single-source items mapping, or FAQ data items.',
    details: {
      has_details: faqHasDetails,
      has_jsonld: faqHasJsonLd,
      shared_data_source: faqSameSource,
      rendered_on_entry: faqUsed,
      faq_item_count: faqDataItems.length,
    },
  })

  // 7. ResultSpacer fixed min-height preventing async CLS
  const resultSpacerComp = allComponentsText.find((c) => /ResultSpacer\.(astro|tsx)$/.test(c.file))
  const resultSpacerHasMinHeight = Boolean(
    resultSpacerComp && /(?:min-height|minHeight)/.test(resultSpacerComp.content),
  )
  const resultSpacerUsed = Boolean(
    (entryPage && /<ResultSpacer\b/.test(entryPage.content)) ||
      allComponentsText.some((c) => !/ResultSpacer\./.test(c.file) && /<ResultSpacer\b/.test(c.content)),
  )
  checks.push({
    id: 'cwv.result_spacer',
    passed: resultSpacerHasMinHeight && resultSpacerUsed,
    severity: 'error',
    message:
      resultSpacerHasMinHeight && resultSpacerUsed
        ? 'ResultSpacer sets explicit min-height and wraps async output area.'
        : 'ResultSpacer missing, lacks min-height, or is unused.',
  })

  // 8. RelatedLinks native SSR <a href> (zero JS onClick-only navigation)
  const relatedComp = allComponentsText.find((c) => /RelatedLinks\.(astro|tsx)$/.test(c.file))
  const relatedUsesAnchor = Boolean(
    relatedComp &&
      /<a\b[^>]*href=/.test(relatedComp.content) &&
      !/onClick\s*=/.test(relatedComp.content),
  )
  const relatedUsed = Boolean(entryPage && /<RelatedLinks\b/.test(entryPage.content))
  checks.push({
    id: 'seo.related_links_native_anchor',
    passed: relatedUsesAnchor && relatedUsed,
    severity: 'error',
    message:
      relatedUsesAnchor && relatedUsed
        ? 'RelatedLinks renders native SSR <a href> without JS onClick routing.'
        : 'RelatedLinks missing, uses JS onClick navigation, or is unused on entry page.',
  })

  // 9. ResponsivePicture <picture> with explicit width & height
  const picComp = allComponentsText.find((c) => /ResponsivePicture\.(astro|tsx)$/.test(c.file))
  const picValid = Boolean(
    picComp &&
      /<picture\b/.test(picComp.content) &&
      /\bwidth\b/.test(picComp.content) &&
      /\bheight\b/.test(picComp.content),
  )
  checks.push({
    id: 'cwv.responsive_picture',
    passed: picValid,
    severity: 'error',
    message: picValid
      ? 'ResponsivePicture renders <picture> with explicit width and height attributes.'
      : 'ResponsivePicture missing or lacks <picture> with explicit width/height.',
  })

  // 10. Zero literal `undefined` leakage in rendered template markup
  const markupFiles = [...allPagesText, ...allComponentsText, ...allLayoutsText]
  const undefinedLeaks: string[] = []
  for (const mf of markupFiles) {
    // Strip frontmatter (`--- ... ---`), <script> blocks, and valid TS/JS type/typeof syntax
    const isTsx = /\.[jt]sx$/i.test(mf.file)
    let body = mf.content
      .replace(/^---[\s\S]*?---/, '')
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(/<pre\b[\s\S]*?<\/pre>/gi, '')
      .replace(/<code\b[\s\S]*?<\/code>/gi, '')
      .replace(/\btypeof\s+[\w.$]+\s*[!=]==?\s*["']undefined["']/g, '')
    if (isTsx) {
      // Only inspect JSX markup lines (exclude TS type annotations like `Foo | undefined` and ternary `: undefined`)
      body = body
        .replace(/\|\s*undefined\b/g, '')
        .replace(/:\s*undefined\b/g, '')
        .replace(/\?\s*[^:\n]+\s*:\s*undefined\b/g, '')
        .replace(/=\s*undefined\b/g, '')
    }
    const textLeakRe = isTsx
      ? />[^<{;=\n]*\bundefined\b[^<};=\n]*</i
      : />[^<{]*\bundefined\b[^<}]*</i
    if (textLeakRe.test(body) || /["']undefined["']/.test(body)) {
      undefinedLeaks.push(mf.file)
    }
  }
  checks.push({
    id: 'seo.zero_undefined_leak',
    passed: undefinedLeaks.length === 0,
    severity: 'error',
    message:
      undefinedLeaks.length === 0
        ? 'Zero literal "undefined" template leakage detected.'
        : `Literal "undefined" found in template markup: ${undefinedLeaks.join(', ')}.`,
    details: { leaking_files: undefinedLeaks },
  })

  // 11. Zero login wall on public entry page
  const hasLoginWall = Boolean(
    entryPage &&
      /(?:requireAuth\s*\(|redirect\s*\(\s*['"]\/login|Sign in to use this tool)/i.test(entryPage.content),
  )
  checks.push({
    id: 'geo.zero_login_wall',
    passed: !hasLoginWall,
    severity: 'error',
    message: !hasLoginWall
      ? 'Public entry page has no blocking login wall.'
      : 'Blocking login wall detected on public tool entry page.',
  })

  // 12. Favicon <link rel="icon"> check
  checks.push(
    buildFaviconStaticCheck([
      rootIndexHtml,
      ...allLayoutsText.map((x) => x.content),
      ...(entryPage ? [entryPage.content] : []),
      serverIndexText,
    ]),
  )

  // 13. Custom @font-face font-display check
  const cssFiles = [
    ...walkAllFiles(webSrcDir, new Set(['.css', '.scss'])),
    ...walkAllFiles(publicDir, new Set(['.css'])),
  ]
  checks.push(
    buildFontDisplayStaticCheck([
      rootIndexHtml,
      ...allLayoutsText.map((x) => x.content),
      ...cssFiles.map((f) => readFileSync(f, 'utf8')),
    ]),
  )

  // 14. Placeholder OG asset guard (non-template apps must not ship /preview-placeholder.svg)
  checks.push(buildNoPlaceholderOgCheck(root))

  // 15. 2025-2026 SEO/GEO structured gates
  checks.push(
    ...buildStaticSeoGeo2026Checks({
      root,
      combinedSource: [
        layoutEntryAndLib,
        ...allComponentsText.map((x) => x.content),
      ].join('\n'),
      usesKitSeoHelper,
      robotsCandidates: [
        resolve(publicDir, 'robots.txt'),
        resolve(root, 'dist', 'robots.txt'),
        resolve(root, 'web', 'dist', 'robots.txt'),
      ],
      llmsCandidates: [
        resolve(publicDir, 'llms.txt'),
        resolve(root, 'dist', 'llms.txt'),
        resolve(root, 'web', 'dist', 'llms.txt'),
      ],
      hasLlmsRoute:
        existsSync(resolve(pagesDir, 'llms.txt.ts')) ||
        existsSync(resolve(pagesDir, 'llms.txt.js')) ||
        existsSync(resolve(pagesDir, 'llms.txt.mjs')) ||
        /["'/]llms\.txt\b/.test(serverIndexText),
      sitemapCandidates: [
        resolve(publicDir, 'sitemap.xml'),
        resolve(root, 'dist', 'sitemap.xml'),
        resolve(root, 'web', 'dist', 'sitemap.xml'),
      ],
    }),
  )

  const passedCount = checks.filter((c) => c.passed).length
  const failedCount = checks.length - passedCount
  return {
    dir: root,
    passed: failedCount === 0,
    total: checks.length,
    passed_count: passedCount,
    failed_count: failedCount,
    checks,
  }
}

export interface HtmlSmokeReport {
  url: string
  status_code: number
  passed: boolean
  checks: SeoCheckResult[]
  metrics: {
    title: string
    title_length: number
    canonical: string | null
    noindex: boolean
    ssr_word_count: number
    faq_jsonld_count: number
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&ndash;/gi, '\u2013')
    .replace(/&mdash;/gi, '\u2014')
    .replace(/&lsquo;/gi, '\u2018')
    .replace(/&rsquo;/gi, '\u2019')
    .replace(/&ldquo;/gi, '\u201c')
    .replace(/&rdquo;/gi, '\u201d')
    .replace(/&hellip;/gi, '\u2026')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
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

export function auditHtmlDocument(
  html: string,
  opts: {
    url: string
    statusCode: number
    allowNoindex?: boolean
    requireNoindex?: boolean
    robotsHeader?: string | null
    robotsTxt?: string | null
    llmsTxt?: string | null
    sitemapXml?: string | null
  },
): HtmlSmokeReport {
  const checks: SeoCheckResult[] = []

  // 1. HTTP status
  checks.push({
    id: 'smoke.http_ok',
    passed: opts.statusCode >= 200 && opts.statusCode < 300,
    severity: 'error',
    message: `HTTP status ${opts.statusCode}.`,
  })

  // 2. Canonical
  const canonMatch = /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i.exec(html) ??
    /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i.exec(html)
  const canonical = canonMatch?.[1] ?? null
  checks.push({
    id: 'smoke.canonical',
    passed: Boolean(canonical),
    severity: 'error',
    message: canonical ? `Canonical: ${canonical}` : 'Missing <link rel="canonical">.',
  })

  // 3. Title <= 60 chars
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = decodeHtmlEntities((titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim())
  checks.push({
    id: 'smoke.title',
    passed: title.length > 0 && title.length <= 60,
    severity: 'error',
    message:
      title.length > 0 && title.length <= 60
        ? `Title OK (${title.length} chars): "${title}".`
        : `Title missing or > 60 chars (${title.length}): "${title}".`,
  })

  // 4. Noindex check
  const blocked = /\b(noindex|none)\b/i
  const headerBlocked = blocked.test(opts.robotsHeader ?? '')
  const metaBlocked = (html.match(/<meta\b[^>]*>/gi) ?? []).some(
    (tag) =>
      /\sname\s*=\s*["']?robots(?:["'\s>])/i.test(tag) &&
      blocked.test(/\scontent\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1] ?? ''),
  )
  const noindex = headerBlocked || metaBlocked
  const source = [headerBlocked && 'X-Robots-Tag', metaBlocked && 'meta robots'].filter(Boolean).join(', ')
  checks.push({
    id: 'smoke.noindex',
    passed: opts.requireNoindex ? noindex : Boolean(opts.allowNoindex) || !noindex,
    severity: 'error',
    message: noindex
      ? 'Noindex detected via ' + source + '.'
      : opts.requireNoindex ? 'Sandbox is missing noindex.' : 'No noindex directive detected.',
  })

  // 5. SSR visible word count >= 60
  const visibleText = decodeHtmlEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<\/?(?:span|a|strong|em|b|i|code|mark|small|sub|sup|abbr|cite|u|s)\b[^>]*>/gi, '')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
  const words = visibleText.split(/\s+/).filter(Boolean)
  const wordCount = words.length
  checks.push({
    id: 'smoke.ssr_word_count',
    passed: wordCount >= 60,
    severity: 'error',
    message: `SSR visible word count: ${wordCount} (minimum 60).`,
  })

  // 6. Zero literal undefined (strip <code> and <pre> so normal technical prose mentioning `undefined` isn't false-flagged)
  const proseWithoutCode = decodeHtmlEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ')
      .replace(/<code\b[\s\S]*?<\/code>/gi, ' ')
      .replace(/<\/?(?:span|a|strong|em|b|i|mark|small|sub|sup|abbr|cite|u|s)\b[^>]*>/gi, '')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
  const hasUndefined = /\bundefined\b/.test(proseWithoutCode)
  checks.push({
    id: 'smoke.zero_undefined',
    passed: !hasUndefined,
    severity: 'error',
    message: !hasUndefined
      ? 'Zero literal "undefined" in visible HTML text.'
      : 'Detected literal "undefined" in visible HTML text.',
  })

  // 7. FAQPage JSON-LD 1:1 parity check against visible HTML FAQ headings/summary/questions
  let faqJsonLdCount = 0
  const jsonLdQuestions: string[] = []
  const faqMismatches: string[] = []
  const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  for (const m of html.matchAll(ldRe)) {
    try {
      const parsed: unknown = JSON.parse(m[1])
      const nodes: Record<string, unknown>[] = []
      collectJsonLdNodes(parsed, nodes)
      for (const node of nodes) {
        if (!hasJsonLdType(node, 'FAQPage')) continue
        const rawEntities = Array.isArray(node.mainEntity)
          ? node.mainEntity
          : node.mainEntity && typeof node.mainEntity === 'object'
            ? [node.mainEntity]
            : []
        for (const rawItem of rawEntities) {
          if (!rawItem || typeof rawItem !== 'object') continue
          const item = rawItem as Record<string, unknown>
          faqJsonLdCount++
          const q = decodeHtmlEntities(String(item.name ?? ''))
            .replace(/\s+/g, ' ')
            .trim()
          const a = decodeHtmlEntities(
            String(((item.acceptedAnswer as Record<string, unknown> | undefined)?.text as string) ?? ''),
          )
            .replace(/\s+/g, ' ')
            .trim()
          if (q) {
            jsonLdQuestions.push(q)
          }
          if (q && !visibleText.includes(q)) {
            faqMismatches.push(`Question not visible in HTML: "${q}"`)
          }
          if (a && !visibleText.includes(a)) {
            faqMismatches.push(`Answer not visible in HTML for "${q}"`)
          }
        }
      }
    } catch {
      faqMismatches.push('Invalid JSON-LD block found.')
    }
  }

  const visibleFaqQuestions = extractVisibleFaqQuestionsFromHtml(html)
  const missingInJsonLd: string[] = []
  const missingInVisibleFaq: string[] = []
  if (faqJsonLdCount > 0 || visibleFaqQuestions.length > 0) {
    const visibleNorm = new Set(visibleFaqQuestions.map((q) => q.toLowerCase()))
    const jsonLdNorm = new Set(jsonLdQuestions.map((q) => q.toLowerCase()))

    for (const vq of visibleFaqQuestions) {
      if (!jsonLdNorm.has(vq.toLowerCase())) {
        missingInJsonLd.push(vq)
        faqMismatches.push(`P1 FAQ drift: visible FAQ question missing from FAQPage JSON-LD: "${vq}"`)
      }
    }
    for (const jq of jsonLdQuestions) {
      if (!visibleNorm.has(jq.toLowerCase())) {
        missingInVisibleFaq.push(jq)
        faqMismatches.push(`P1 FAQ drift: FAQPage JSON-LD question not matched by visible FAQ heading/summary: "${jq}"`)
      }
    }
  }

  checks.push({
    id: 'smoke.faq_jsonld_parity',
    passed: faqMismatches.length === 0,
    severity: 'error',
    message:
      faqMismatches.length === 0
        ? `FAQ JSON-LD 1:1 parity verified (${faqJsonLdCount} items matched visible HTML).`
        : `FAQ JSON-LD P1 parity drift: ${faqMismatches.join('; ')}`,
    details: {
      faq_count: faqJsonLdCount,
      visible_faq_count: visibleFaqQuestions.length,
      ...(faqMismatches.length > 0 ? { priority: 'P1', drift: true } : { drift: false }),
      ...(missingInJsonLd.length > 0 ? { missing_in_jsonld: missingInJsonLd } : {}),
      ...(missingInVisibleFaq.length > 0 ? { missing_in_visible: missingInVisibleFaq } : {}),
      mismatches: faqMismatches,
    },
  })

  // 8. Favicon <link rel="icon"> check
  const favMatch = FAVICON_LINK_TAG_RE.exec(html)
  const favHref = favMatch ? extractLinkHrefAttr(favMatch[0]) : null
  checks.push({
    id: 'smoke.favicon',
    passed: true,
    severity: favMatch ? 'error' : 'warning',
    message: favMatch
      ? `Favicon <link rel="icon"> found${favHref ? ` (${favHref})` : ''}.`
      : 'Warning: missing <link rel="icon"> favicon tag in HTML <head>.',
    details: {
      present: Boolean(favMatch),
      ...(favHref ? { href: favHref } : {}),
      ...(!favMatch ? { warning: true } : {}),
    },
  })

  // 9. og:image presence & recommended 1200x630 metadata check
  const extractMetaContent = (prop: string): string | null => {
    const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const tagRe = new RegExp(
      `<meta\\b[^>]*\\b(?:property|name)\\s*=\\s*["']${escaped}["'][^>]*>`,
      'i',
    )
    const tagMatch = tagRe.exec(html)
    if (!tagMatch) return null
    const contentMatch = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tagMatch[0])
    return contentMatch?.[1]?.trim() || null
  }
  const ogImage = extractMetaContent('og:image')
  const ogWidthRaw = extractMetaContent('og:image:width')
  const ogHeightRaw = extractMetaContent('og:image:height')
  const ogWidth = ogWidthRaw && /^\d+$/.test(ogWidthRaw) ? Number.parseInt(ogWidthRaw, 10) : null
  const ogHeight = ogHeightRaw && /^\d+$/.test(ogHeightRaw) ? Number.parseInt(ogHeightRaw, 10) : null
  const ogIsPlaceholder = Boolean(ogImage && /preview-placeholder/i.test(ogImage))
  const ogMatchesRecommended = ogWidth === 1200 && ogHeight === 630
  const ogHasDimensions = ogWidth !== null && ogHeight !== null
  const ogNeedsWarning = !ogImage || ogIsPlaceholder || !ogMatchesRecommended
  checks.push({
    id: 'smoke.og_image',
    passed: true,
    severity: ogNeedsWarning ? 'warning' : 'error',
    message: !ogImage
      ? 'Warning: missing <meta property="og:image"> — add a 1200x630 social preview image with og:image:width and og:image:height.'
      : ogIsPlaceholder
        ? 'Warning: og:image points to preview-placeholder — replace with a branded 1200x630 social preview image.'
        : !ogHasDimensions
          ? 'Warning: og:image found, but missing recommended og:image:width (1200) and og:image:height (630) metadata.'
          : !ogMatchesRecommended
            ? `Warning: og:image dimensions ${ogWidth}x${ogHeight} differ from recommended 1200x630.`
            : 'og:image and recommended 1200x630 metadata found.',
    details: {
      present: Boolean(ogImage),
      value: ogImage,
      placeholder: ogIsPlaceholder,
      width: ogWidth,
      height: ogHeight,
      recommended_dimensions: '1200x630',
      matches_recommended_1200x630: ogMatchesRecommended,
      ...(ogNeedsWarning ? { warning: true } : {}),
    },
  })

  // 10. Custom @font-face font-display check
  const fontAudit = auditFontDisplayInSources([html])
  const fontMissing = fontAudit.missing_font_display_count > 0
  checks.push({
    id: 'smoke.font_display',
    passed: true,
    severity: fontMissing ? 'warning' : 'error',
    message: fontMissing
      ? `Warning: ${fontAudit.missing_font_display_count} custom @font-face rule(s) missing font-display (use font-display: swap or optional).`
      : fontAudit.font_face_count > 0
        ? `All ${fontAudit.font_face_count} inline @font-face rule(s) declare font-display.`
        : 'No inline @font-face rules missing font-display.',
    details: {
      ...fontAudit,
      ...(fontMissing ? { warning: true } : {}),
    },
  })

  // 11. 2025-2026 SEO/GEO live HTML signals
  const signals2026 = inspectHtmlSeoGeo2026Signals(html, {
    robotsHeader: opts.robotsHeader,
    sitemapXml: opts.sitemapXml,
  })

  checks.push({
    id: 'smoke.max_image_preview_large',
    passed: true,
    severity: noindex || signals2026.max_image_preview_large ? 'error' : 'warning',
    message: noindex
      ? 'Page is noindex; max-image-preview:large not required.'
      : signals2026.max_image_preview_large
        ? 'max-image-preview:large directive detected for large SERP image previews.'
        : 'Warning: missing max-image-preview:large in <meta name="robots"> or X-Robots-Tag.',
    details: {
      present: signals2026.max_image_preview_large,
      not_applicable: noindex,
      ...(!noindex && !signals2026.max_image_preview_large ? { warning: true } : {}),
    },
  })

  checks.push({
    id: 'smoke.serp_thumbnail_ready',
    passed: true,
    severity: signals2026.serp_thumbnail_ready ? 'error' : 'warning',
    message: signals2026.serp_thumbnail_ready
      ? 'SERP thumbnail metadata ready (og:image + twitter:image and/or ImageObject/primaryImageOfPage JSON-LD).'
      : 'Warning: SERP thumbnail metadata incomplete (add og:image + twitter:image and/or ImageObject primaryImageOfPage JSON-LD).',
    details: {
      ready: signals2026.serp_thumbnail_ready,
      og_image: Boolean(signals2026.og_image),
      twitter_image: Boolean(signals2026.twitter_image),
      image_object_jsonld: signals2026.has_image_object_jsonld,
      ...(!signals2026.serp_thumbnail_ready ? { warning: true } : {}),
    },
  })

  checks.push({
    id: 'smoke.geo_answer_capsule_or_table',
    passed: true,
    severity: signals2026.geo_answer_capsule_or_table ? 'error' : 'warning',
    message: signals2026.geo_answer_capsule_or_table
      ? `SSR GEO extractable content detected (${[signals2026.has_answer_capsule && 'answer capsule', signals2026.has_table && '<table>'].filter(Boolean).join(' + ')}).`
      : 'Warning: raw SSR HTML has neither Answer Capsule ("Short answer:" / .geo-capsule / .answer-capsule) nor comparison <table>.',
    details: {
      ready: signals2026.geo_answer_capsule_or_table,
      has_answer_capsule: signals2026.has_answer_capsule,
      has_table: signals2026.has_table,
      ...(!signals2026.geo_answer_capsule_or_table ? { warning: true } : {}),
    },
  })

  checks.push({
    id: 'smoke.image_sitemap_and_hreflang',
    passed: true,
    severity:
      signals2026.hreflang_count > 0 || signals2026.sitemap_image_count > 0 ? 'error' : 'info',
    message:
      signals2026.hreflang_count > 0 || signals2026.sitemap_image_count > 0
        ? `Found ${signals2026.hreflang_count} hreflang alternate(s) and ${signals2026.sitemap_image_count} sitemap <image:image> entries.`
        : 'Info: no hreflang alternates or sitemap <image:image> entries detected.',
    details: {
      advisory: true,
      hreflang_count: signals2026.hreflang_count,
      hreflangs: signals2026.hreflangs,
      sitemap_image_count: signals2026.sitemap_image_count,
      sitemap_hreflang_count: signals2026.sitemap_hreflang_count,
    },
  })

  if (opts.robotsTxt !== undefined) {
    if (opts.robotsTxt === null || !opts.robotsTxt.trim()) {
      checks.push({
        id: 'smoke.ai_crawler_policy',
        passed: true,
        severity: 'warning',
        message: 'Warning: /robots.txt missing or empty during live probe.',
        details: { policy: 'missing', allowed_all: true, warning: true },
      })
    } else {
      const aiPolicy = inspectRobotsAiCrawlerPolicy(opts.robotsTxt)
      const sandboxNoindexExempt = Boolean(opts.requireNoindex || (opts.allowNoindex && noindex))
      checks.push({
        id: 'smoke.ai_crawler_policy',
        passed: aiPolicy.allowed_all || sandboxNoindexExempt,
        severity: 'error',
        message: aiPolicy.allowed_all
          ? `robots.txt allows mainstream AI crawlers (policy=${aiPolicy.policy}).`
          : sandboxNoindexExempt
            ? 'Sandbox/noindex policy active; robots.txt crawler block is expected.'
            : `robots.txt blocks AI crawler(s): ${aiPolicy.blocked.join(', ')}.`,
        details: {
          ...aiPolicy,
          ...(sandboxNoindexExempt ? { sandbox_noindex_exempt: true } : {}),
        },
      })
    }
  }

  if (opts.llmsTxt !== undefined) {
    if (opts.llmsTxt === null) {
      checks.push({
        id: 'smoke.llms_txt_present',
        passed: true,
        severity: 'warning',
        message: 'Warning: /llms.txt returned non-200 or missing during live probe.',
        details: { valid: false, present: false, warning: true },
      })
    } else {
      const llmsAudit = inspectLlmsTxtContent(opts.llmsTxt)
      checks.push({
        id: 'smoke.llms_txt_present',
        passed: llmsAudit.valid,
        severity: llmsAudit.valid ? 'error' : 'warning',
        message: llmsAudit.valid
          ? `Valid non-empty Markdown /llms.txt found (${llmsAudit.bytes} bytes).`
          : 'Warning: /llms.txt is empty or returned HTML fallback instead of Markdown.',
        details: {
          present: llmsAudit.valid,
          ...llmsAudit,
          ...(!llmsAudit.valid ? { warning: true } : {}),
        },
      })
    }
  }

  return {
    url: opts.url,
    status_code: opts.statusCode,
    passed: checks.every((c) => c.passed),
    checks,
    metrics: {
      title,
      title_length: title.length,
      canonical,
      noindex,
      ssr_word_count: wordCount,
      faq_jsonld_count: faqJsonLdCount,
    },
  }
}
