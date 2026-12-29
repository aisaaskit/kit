import { cancelResponseQuietly, createTimedAbort, readTruncatedText } from '../_internal.js'
import { generateOperationId, type FetchLike } from '../types.js'
import { assertSafePublicUrl, decodeHtmlEntities, extractHtmlPage } from '../web.js'
import { evaluateWcagContrast } from './wcag-contrast.js'

export type WcagSeverity = 'critical' | 'serious' | 'moderate' | 'minor'
export type WcagCheckStatus = 'pass' | 'fail' | 'warning'
export type WcagLevel = 'A' | 'AA' | 'AAA'
export type WcagPrinciple = 'Perceivable' | 'Operable' | 'Understandable' | 'Robust'
export type WcagGrade = 'A' | 'B' | 'C' | 'D' | 'F'
export type WcagAdaRisk = 'low' | 'moderate' | 'high' | 'critical'

export interface WcagRuleCheck {
  id: string
  wcag: string
  level: WcagLevel
  principle: WcagPrinciple
  severity: WcagSeverity
  status: WcagCheckStatus
  title: string
  impact: string
  count: number
  evidence: string[]
  fix_summary: string
  fix_before: string
  fix_after: string
}

export interface WcagPatch {
  rule_id: string
  wcag: string
  explanation: string
  before: string
  after: string
}

export interface WcagAuditResult {
  operation_id: string
  source_type: 'url' | 'html'
  target_url: string | null
  page_title: string
  score: number
  grade: WcagGrade
  ada_risk: WcagAdaRisk
  summary: string
  word_count: number
  total_checks: number
  passed_count: number
  failed_count: number
  warning_count: number
  severity_counts: Record<WcagSeverity, number>
  checks: WcagRuleCheck[]
  recommendations: string[]
  generated_at: string
}

export interface WcagEvaluateOptions {
  operationId?: string
  sourceType?: 'url' | 'html'
  targetUrl?: string | null
  mode?: 'quick' | 'detailed'
}

export interface FetchHtmlForWcagOptions {
  fetchImpl?: FetchLike
  timeoutMs?: number
  maxBytes?: number
  maxRedirects?: number
  userAgent?: string
  signal?: AbortSignal
}

export interface FetchHtmlResult {
  finalUrl: string
  status: number
  html: string
}

export interface WcagScanInput {
  url?: string
  input?: string
  mode?: 'quick' | 'detailed'
}

const DEFAULT_USER_AGENT = 'AISaaS-SiteAudit/1.0 (+https://aisaaskit.dev)'

const VALID_ARIA_ROLES = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button',
  'caption', 'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary',
  'contentinfo', 'definition', 'deletion', 'dialog', 'directory', 'document', 'emphasis',
  'feed', 'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img',
  'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'mark', 'marquee',
  'math', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'meter',
  'navigation', 'none', 'note', 'option', 'paragraph', 'presentation', 'progressbar',
  'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar', 'search',
  'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong', 'subscript',
  'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox',
  'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
])

const GENERIC_LINK_TEXT = new Set([
  'click here', 'here', 'read more', 'more', 'learn more', 'link', 'details', 'this link',
])

function getAttr(tagHtml: string, attrName: string): string | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
  const match = re.exec(tagHtml)
  if (!match) return null
  return decodeHtmlEntities((match[1] ?? match[2] ?? match[3] ?? '').trim())
}

function hasAttr(tagHtml: string, attrName: string): boolean {
  const re = new RegExp(`\\b${attrName}(?:\\s*=|\\s|>|\\/)`, 'i')
  return re.test(tagHtml)
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(
    raw
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
}

function snippet(raw: string, maxLen = 110): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

export function generateWcagPatchForRule(ruleId: string, offendingHtml?: string): WcagPatch {
  const sample = offendingHtml?.trim()
  switch (ruleId) {
    case 'html-lang':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 3.1.1 (Level A)',
        explanation:
          'Declare the primary document language on the root <html> element so screen readers choose the right speech synthesizer.',
        before: sample || '<html>',
        after: '<html lang="en">',
      }
    case 'document-title':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 2.4.2 (Level A)',
        explanation:
          'Provide a concise, unique <title> inside <head> describing the page topic or purpose.',
        before: sample || '<head><meta charset="utf-8"></head>',
        after:
          '<head>\n  <meta charset="utf-8">\n  <title>Product Name — Descriptive Page Title</title>\n</head>',
      }
    case 'h1-presence':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 1.3.1 / 2.4.6 (Level AA)',
        explanation:
          'Use exactly one descriptive <h1> per page representing the primary topic; use <h2>–<h6> for subsections.',
        before: sample || '<div class="hero-title">Welcome</div>',
        after: '<h1 class="hero-title">Welcome to Our Accessible Page</h1>',
      }
    case 'heading-order':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 1.3.1 (Level A)',
        explanation:
          'Do not skip heading levels (e.g., H1 directly to H3). Style visual size with CSS classes instead of skipping semantic levels.',
        before: sample || '<h1>Main Title</h1>\n<h3>Section Subtitle</h3>',
        after: '<h1>Main Title</h1>\n<h2 class="text-lg">Section Subtitle</h2>',
      }
    case 'img-alt':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 1.1.1 (Level A)',
        explanation:
          'Add meaningful alt text describing informative images, or alt="" for purely decorative graphics.',
        before: sample || '<img src="/product.jpg">',
        after:
          '<img src="/product.jpg" alt="Descriptive text for the image" width="600" height="400">',
      }
    case 'form-label':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 1.3.1 / 3.3.2 (Level A)',
        explanation:
          'Bind every form input to a visible <label for="..."> (placeholder text alone disappears on focus and fails WCAG).',
        before: sample || '<input id="email" type="email" placeholder="Enter your email">',
        after:
          '<label for="email">Email address</label>\n<input id="email" name="email" type="email" autocomplete="email" placeholder="you@company.com">',
      }
    case 'button-name':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 4.1.2 (Level A)',
        explanation:
          'Icon-only buttons must expose an accessible name via aria-label or visually hidden text, and mark decorative SVG icons aria-hidden="true".',
        before: sample || '<button class="menu-toggle"><svg viewBox="0 0 24 24"></svg></button>',
        after:
          '<button type="button" class="menu-toggle" aria-label="Open navigation menu">\n  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"></svg>\n</button>',
      }
    case 'link-name':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 2.4.4 (Level A)',
        explanation:
          'Replace vague link labels ("Click here", "Read more") or empty icon links with descriptive destination text or aria-label.',
        before: sample || '<a href="/sizing">Click here</a>',
        after: '<a href="/sizing">View sizing guide</a>',
      }
    case 'viewport-zoom':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 1.4.4 (Level AA)',
        explanation:
          'Never lock pinch-to-zoom with user-scalable=no or maximum-scale=1 so low-vision users can zoom to 200%+.',
        before:
          sample ||
          '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">',
        after: '<meta name="viewport" content="width=device-width, initial-scale=1">',
      }
    case 'landmark-main':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 1.3.1 / 2.4.1 (Level A)',
        explanation: 'Wrap the primary page content in a single <main id="main-content"> landmark.',
        before: sample || '<div class="content">...</div>',
        after: '<main id="main-content" class="content">...</main>',
      }
    case 'landmark-nav-header':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 1.3.1 (Level A)',
        explanation:
          'Use semantic <header>, <nav aria-label="Primary">, and <footer> landmarks instead of generic <div> wrappers.',
        before: sample || '<div class="top-bar"><a href="/">Home</a></div>',
        after: '<header>\n  <nav aria-label="Primary"><a href="/">Home</a></nav>\n</header>',
      }
    case 'skip-link':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 2.4.1 (Level A)',
        explanation:
          'Add a keyboard-focusable Skip to Main Content link as the first element inside <body>.',
        before: sample || '<body>\n  <header>...</header>',
        after:
          '<body>\n  <a href="#main-content" class="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:bg-white focus:px-4 focus:py-2">Skip to main content</a>\n  <header>...</header>',
      }
    case 'tabindex-positive':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 2.4.3 (Level A)',
        explanation:
          'Remove positive tabindex (> 0) attributes and rely on natural DOM order with tabindex="0" or native interactive controls.',
        before: sample || '<button tabindex="3">Menu</button>',
        after: '<button type="button">Menu</button>',
      }
    case 'iframe-title':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 4.1.2 (Level A)',
        explanation:
          'Add a descriptive title attribute to every <iframe> so screen reader users know what the embedded widget contains.',
        before: sample || '<iframe src="https://reviews.example.com/widget"></iframe>',
        after:
          '<iframe src="https://reviews.example.com/widget" title="Embedded customer reviews"></iframe>',
      }
    case 'duplicate-id':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 4.1.1 / 4.1.2 (Level A)',
        explanation:
          'Ensure every id attribute is unique across the document so <label for> and aria-labelledby resolve reliably.',
        before: sample || '<input id="email" type="email">\n<input id="email" type="text">',
        after:
          '<input id="newsletter-email" type="email">\n<input id="coupon-code" type="text">',
      }
    case 'inline-contrast':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 1.4.3 (Level AA)',
        explanation:
          'Ensure body text maintains at least a 4.5:1 contrast ratio (3:1 for large 18pt+/14pt bold text) against its background.',
        before: sample || '<p style="color:#9ca3af; background-color:#ffffff;">Shipping note</p>',
        after: '<p style="color:#4b5563; background-color:#ffffff;">Shipping note</p>',
      }
    case 'focus-outline-removed':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 2.4.7 / 2.4.11 (Level AA)',
        explanation:
          'Never strip focus outlines without supplying a high-contrast :focus-visible ring.',
        before: sample || 'button:focus { outline: none; }',
        after: 'button:focus-visible { outline: 2px solid #1d4ed8; outline-offset: 2px; }',
      }
    case 'aria-valid-roles':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 4.1.2 (Level A)',
        explanation:
          'Only use valid WAI-ARIA role tokens and never place interactive focusable elements inside aria-hidden="true".',
        before: sample || '<div aria-hidden="true"><button>Close</button></div>',
        after:
          '<div><button type="button" aria-label="Close dialog"><span aria-hidden="true">&times;</span></button></div>',
      }
    case 'target-size-hint':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 2.5.8 (Level AA)',
        explanation:
          'WCAG 2.2 requires pointer targets to be at least 24×24 CSS pixels (44×44px recommended for touch).',
        before: sample || '<button style="width:18px;height:18px;">×</button>',
        after:
          '<button type="button" style="min-width:44px;min-height:44px;" aria-label="Close">×</button>',
      }
    case 'media-captions-table':
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 SC 1.2.2 / 1.3.1 (Level A)',
        explanation:
          'Provide <track kind="captions"> on videos and <th scope="col|row"> headers on data tables.',
        before: sample || '<table><tr><td>Plan</td><td>Price</td></tr></table>',
        after:
          '<table>\n  <caption>Plan comparison</caption>\n  <thead><tr><th scope="col">Plan</th><th scope="col">Price</th></tr></thead>\n  <tbody><tr><td>Pro</td><td>$29/mo</td></tr></tbody>\n</table>',
      }
    default:
      return {
        rule_id: ruleId,
        wcag: 'WCAG 2.2 Level AA',
        explanation:
          'Use semantic HTML elements, clear labels, and high-contrast keyboard focus states.',
        before: sample || '<div>Action</div>',
        after: '<button type="button">Action</button>',
      }
  }
}

function preserveLineBreaks(segment: string): string {
  return segment.replace(/[^\r\n]/g, ' ')
}

function stripNonDomBlocksPreservingLines(rawHtml: string): {
  domHtml: string
  embeddedCssBlocks: string[]
} {
  const withoutCommentsAndScripts = rawHtml
    .replace(/<!--[\s\S]*?-->/g, preserveLineBreaks)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, preserveLineBreaks)

  const embeddedCssBlocks: string[] = []
  const domHtml = withoutCommentsAndScripts.replace(
    /<style\b[^>]*>([\s\S]*?)<\/style>/gi,
    (fullMatch, cssContent: string) => {
      embeddedCssBlocks.push(cssContent.replace(/\/\*[\s\S]*?\*\//g, preserveLineBreaks))
      return preserveLineBreaks(fullMatch)
    },
  )

  return { domHtml, embeddedCssBlocks }
}

/**
 * Deterministic 20-rule WCAG 2.2 Level AA static HTML accessibility evaluator.
 * Pure, edge-safe, zero DOM/browser dependency.
 */
export function evaluateWcagHtml(
  rawHtml: string,
  options: WcagEvaluateOptions = {},
): WcagAuditResult {
  const operationId = options.operationId ?? generateOperationId('wcag')
  const sourceType = options.sourceType ?? 'html'
  const html = rawHtml.trim()
  const isLikelyMarkup = /<[a-z][\s\S]*>/i.test(html)
  const rawEffectiveHtml = isLikelyMarkup ? html : `<main><p>${html}</p></main>`
  const { domHtml: effectiveHtml, embeddedCssBlocks } =
    stripNonDomBlocksPreservingLines(rawEffectiveHtml)
  const extracted = extractHtmlPage(effectiveHtml, options.targetUrl || 'https://example.com')
  const visibleText = stripHtmlTags(effectiveHtml)
  const wordCount = visibleText ? visibleText.split(/\s+/).filter(Boolean).length : 0

  const checks: WcagRuleCheck[] = []

  const pushCheck = (
    base: Omit<WcagRuleCheck, 'fix_before' | 'fix_after'> & {
      offendingSample?: string
    },
  ) => {
    const patch = generateWcagPatchForRule(base.id, base.offendingSample)
    checks.push({
      id: base.id,
      wcag: base.wcag,
      level: base.level,
      principle: base.principle,
      severity: base.severity,
      status: base.status,
      title: base.title,
      impact: base.impact,
      count: base.count,
      evidence: base.evidence.slice(0, 4),
      fix_summary: base.fix_summary,
      fix_before: patch.before,
      fix_after: patch.after,
    })
  }

  // 1. html[lang] (SC 3.1.1 A)
  const htmlTagMatch = /<html\b[^>]*>/i.exec(effectiveHtml)
  const langVal = htmlTagMatch ? getAttr(htmlTagMatch[0], 'lang') : null
  const validLang = Boolean(langVal && /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(langVal))
  pushCheck({
    id: 'html-lang',
    wcag: '3.1.1',
    level: 'A',
    principle: 'Understandable',
    severity: 'serious',
    status: !htmlTagMatch && !isLikelyMarkup ? 'warning' : validLang ? 'pass' : 'fail',
    title: 'Document <html> has valid lang attribute',
    impact:
      'Screen readers mispronounce entire pages when no BCP-47 language tag is declared.',
    count: validLang ? 0 : 1,
    evidence: validLang
      ? [`<html lang="${langVal}">`]
      : [htmlTagMatch ? snippet(htmlTagMatch[0]) : 'Missing <html lang="en"> root attribute'],
    fix_summary:
      'Add a valid BCP-47 lang attribute such as lang="en" to the root <html> tag.',
    offendingSample: htmlTagMatch?.[0],
  })

  // 2. <title> (SC 2.4.2 A)
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(effectiveHtml)
  const pageTitle = titleMatch
    ? decodeHtmlEntities(titleMatch[1]!.replace(/\s+/g, ' ').trim())
    : extracted.title
  const titleOk = pageTitle.length >= 4
  pushCheck({
    id: 'document-title',
    wcag: '2.4.2',
    level: 'A',
    principle: 'Operable',
    severity: 'serious',
    status: titleOk ? 'pass' : 'fail',
    title: 'Page has descriptive <title> element',
    impact:
      'Assistive technology announces the <title> first when switching tabs or loading a page.',
    count: titleOk ? 0 : 1,
    evidence: titleOk
      ? [snippet(pageTitle, 80)]
      : ['Missing or empty <title> tag inside <head>.'],
    fix_summary:
      'Include a unique, concise <title> element (under 60 characters) inside <head>.',
  })

  // 3. <h1> presence & uniqueness (SC 1.3.1 / 2.4.6 AA)
  const headingMatches = [...effectiveHtml.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)]
  const h1List = headingMatches.filter((m) => m[1] === '1')
  const h1Ok = h1List.length === 1 && stripHtmlTags(h1List[0]![2]!).length > 0
  pushCheck({
    id: 'h1-presence',
    wcag: '2.4.6',
    level: 'AA',
    principle: 'Operable',
    severity: 'moderate',
    status: h1Ok ? 'pass' : h1List.length > 1 ? 'warning' : 'fail',
    title: 'Single primary <h1> heading present',
    impact:
      'Screen reader users navigate by headings; missing or duplicate H1 elements obscure page hierarchy.',
    count: h1Ok ? 0 : Math.max(1, h1List.length),
    evidence:
      h1List.length === 0
        ? ['No <h1> element found in document.']
        : h1List.map((m) => `<h1>${snippet(stripHtmlTags(m[2]!), 60)}</h1>`),
    fix_summary: 'Use exactly one descriptive <h1> per page for the main topic.',
  })

  // 4. Heading hierarchy order (SC 1.3.1 A)
  const levels = headingMatches.map((m) => Number(m[1]))
  const skips: string[] = []
  for (let i = 1; i < levels.length; i += 1) {
    const prev = levels[i - 1]!
    const curr = levels[i]!
    if (curr > prev + 1) {
      skips.push(
        `Skipped from <h${prev}> to <h${curr}> (${snippet(stripHtmlTags(headingMatches[i]![2]!), 45)})`,
      )
    }
  }
  if (levels.length > 0 && levels[0]! > 2) {
    skips.unshift(`First heading starts at <h${levels[0]}> instead of <h1>`)
  }
  pushCheck({
    id: 'heading-order',
    wcag: '1.3.1',
    level: 'A',
    principle: 'Perceivable',
    severity: 'moderate',
    status: skips.length === 0 ? 'pass' : 'fail',
    title: 'Heading levels do not skip ranks',
    impact:
      'Jumping from H1 to H3 breaks outline navigation for screen reader and keyboard users.',
    count: skips.length,
    evidence: skips.length
      ? skips
      : [`Sequential heading outline (${levels.map((l) => `H${l}`).join(' → ') || 'none'})`],
    fix_summary:
      'Nest headings sequentially (H1 → H2 → H3) without skipping intermediate levels.',
  })

  // 5. <img> alt text (SC 1.1.1 A)
  const imgTags = [...effectiveHtml.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0])
  const missingAlt = imgTags.filter((tag) => !hasAttr(tag, 'alt'))
  const emptyAlt = imgTags.filter((tag) => {
    const alt = getAttr(tag, 'alt')
    const role = getAttr(tag, 'role')?.toLowerCase()
    const ariaHidden = getAttr(tag, 'aria-hidden')?.toLowerCase()
    return alt === '' && role !== 'presentation' && role !== 'none' && ariaHidden !== 'true'
  })
  pushCheck({
    id: 'img-alt',
    wcag: '1.1.1',
    level: 'A',
    principle: 'Perceivable',
    severity: 'critical',
    status: missingAlt.length > 0 ? 'fail' : emptyAlt.length > 0 ? 'warning' : 'pass',
    title: 'Images include accessible alt text',
    impact:
      'Blind and low-vision visitors cannot perceive product photos or charts without alternative text.',
    count: missingAlt.length + emptyAlt.length,
    evidence:
      missingAlt.length > 0
        ? missingAlt.map((t) => snippet(t))
        : emptyAlt.length > 0
          ? emptyAlt.map((t) => `Empty alt="" without role="presentation": ${snippet(t)}`)
          : [`All ${imgTags.length} <img> element(s) include alt attributes.`],
    fix_summary:
      'Add concise alt="..." text to informative images, or role="presentation" alt="" for decorative images.',
    offendingSample: missingAlt[0] ?? emptyAlt[0],
  })

  // 6. Form controls have labels (SC 1.3.1 / 3.3.2 A)
  const labelForIds = new Set(
    [...effectiveHtml.matchAll(/<label\b[^>]*>/gi)]
      .map((m) => getAttr(m[0], 'for'))
      .filter((v): v is string => Boolean(v)),
  )
  const controlMatches = [...effectiveHtml.matchAll(/<(input|select|textarea)\b[^>]*>/gi)]
  const unlabeledControls: string[] = []
  for (const m of controlMatches) {
    const tag = m[0]
    const tagName = m[1]!.toLowerCase()
    const type = (getAttr(tag, 'type') ?? '').toLowerCase()
    if (tagName === 'input' && ['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) {
      continue
    }
    const id = getAttr(tag, 'id')
    const ariaLabel = getAttr(tag, 'aria-label')
    const ariaLabelledBy = getAttr(tag, 'aria-labelledby')
    const titleAttr = getAttr(tag, 'title')
    const beforeCtx = effectiveHtml.slice(Math.max(0, (m.index ?? 0) - 240), m.index ?? 0)
    const wrappedInLabel = /<label\b[^>]*>(?:(?!<\/label>)[\s\S])*$/i.test(beforeCtx)
    const hasLabel = Boolean(
      (id && labelForIds.has(id)) ||
        (ariaLabel && ariaLabel.length > 0) ||
        (ariaLabelledBy && ariaLabelledBy.length > 0) ||
        (titleAttr && titleAttr.length > 0) ||
        wrappedInLabel,
    )
    if (!hasLabel) unlabeledControls.push(snippet(tag))
  }
  pushCheck({
    id: 'form-label',
    wcag: '3.3.2',
    level: 'A',
    principle: 'Understandable',
    severity: 'critical',
    status: unlabeledControls.length === 0 ? 'pass' : 'fail',
    title: 'Form inputs have programmatic labels',
    impact:
      'Screen readers announce unlabeled fields only as "edit text", blocking checkout and sign-up.',
    count: unlabeledControls.length,
    evidence: unlabeledControls.length
      ? unlabeledControls
      : ['All detected form controls are properly labeled.'],
    fix_summary:
      'Pair each <input>, <select>, and <textarea> with <label for="id"> or aria-label.',
    offendingSample: unlabeledControls[0],
  })

  // 7. Buttons have accessible names (SC 4.1.2 A)
  const buttonMatches = [...effectiveHtml.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)]
  const unnamedButtons: string[] = []
  for (const m of buttonMatches) {
    const openTag = `<button${m[1] ?? ''}>`
    const innerText = stripHtmlTags(m[2] ?? '')
    const ariaLabel = getAttr(openTag, 'aria-label')
    const ariaLabelledBy = getAttr(openTag, 'aria-labelledby')
    const titleAttr = getAttr(openTag, 'title')
    const imgAltInside = /<img\b[^>]*\balt\s*=\s*["'][^"']+["']/i.test(m[2] ?? '')
    if (!innerText && !ariaLabel && !ariaLabelledBy && !titleAttr && !imgAltInside) {
      unnamedButtons.push(snippet(m[0]))
    }
  }
  pushCheck({
    id: 'button-name',
    wcag: '4.1.2',
    level: 'A',
    principle: 'Robust',
    severity: 'critical',
    status: unnamedButtons.length === 0 ? 'pass' : 'fail',
    title: 'Buttons expose discernible accessible names',
    impact:
      'Icon-only buttons without aria-label are announced simply as "button" with no clue to their action.',
    count: unnamedButtons.length,
    evidence: unnamedButtons.length
      ? unnamedButtons
      : ['All detected <button> controls have accessible names.'],
    fix_summary: 'Add visible text or aria-label="..." to every icon-only <button>.',
    offendingSample: unnamedButtons[0],
  })

  // 8. Links have descriptive text (SC 2.4.4 A)
  const linkMatches = [...effectiveHtml.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)]
  const badLinks: string[] = []
  for (const m of linkMatches) {
    const openTag = `<a${m[1] ?? ''}>`
    const href = getAttr(openTag, 'href')
    if (href === null) continue
    const text = stripHtmlTags(m[2] ?? '')
    const ariaLabel = getAttr(openTag, 'aria-label')
    const ariaLabelledBy = getAttr(openTag, 'aria-labelledby')
    const imgAltInside = /<img\b[^>]*\balt\s*=\s*["'][^"']+["']/i.test(m[2] ?? '')
    const effectiveLabel = (ariaLabel || text).trim().toLowerCase()
    if (!effectiveLabel && !ariaLabelledBy && !imgAltInside) {
      badLinks.push(`Empty link: ${snippet(m[0])}`)
    } else if (GENERIC_LINK_TEXT.has(effectiveLabel)) {
      badLinks.push(`Vague link text "${text}": ${snippet(m[0])}`)
    }
  }
  pushCheck({
    id: 'link-name',
    wcag: '2.4.4',
    level: 'A',
    principle: 'Operable',
    severity: 'serious',
    status: badLinks.length === 0 ? 'pass' : 'fail',
    title: 'Links have descriptive, non-generic text',
    impact:
      'Empty links or vague anchors like "Click here" fail link-list navigation in NVDA and VoiceOver.',
    count: badLinks.length,
    evidence: badLinks.length
      ? badLinks
      : ['All hyperlinks provide meaningful destination text.'],
    fix_summary:
      'Replace empty or generic ("click here", "read more") links with specific action/destination text.',
    offendingSample: badLinks[0],
  })

  // 9. Viewport zoom not disabled (SC 1.4.4 AA)
  const viewportMatch = /<meta\b[^>]*name\s*=\s*["']viewport["'][^>]*>/i.exec(effectiveHtml)
  const viewportContent = viewportMatch
    ? (getAttr(viewportMatch[0], 'content') ?? '').toLowerCase()
    : ''
  const disablesZoom =
    /user-scalable\s*=\s*(no|0)/i.test(viewportContent) ||
    /maximum-scale\s*=\s*(?:0(?:\.\d+)?|1(?:\.0+)?)(?:[\s,;]|$)/i.test(viewportContent)
  pushCheck({
    id: 'viewport-zoom',
    wcag: '1.4.4',
    level: 'AA',
    principle: 'Perceivable',
    severity: 'critical',
    status: disablesZoom ? 'fail' : 'pass',
    title: 'Viewport permits mobile pinch-to-zoom (200%+)',
    impact:
      'Setting user-scalable=no or maximum-scale=1 prevents low-vision mobile visitors from enlarging text.',
    count: disablesZoom ? 1 : 0,
    evidence: disablesZoom
      ? [snippet(viewportMatch?.[0] ?? viewportContent)]
      : [viewportMatch ? snippet(viewportMatch[0]) : 'Viewport does not restrict zooming.'],
    fix_summary: 'Remove user-scalable=no and maximum-scale=1 from the viewport meta tag.',
    offendingSample: viewportMatch?.[0],
  })

  // 10. <main> landmark (SC 1.3.1 / 2.4.1 A)
  const hasMain =
    /<main\b/i.test(effectiveHtml) || /role\s*=\s*["']main["']/i.test(effectiveHtml)
  pushCheck({
    id: 'landmark-main',
    wcag: '1.3.1',
    level: 'A',
    principle: 'Perceivable',
    severity: 'serious',
    status: hasMain ? 'pass' : 'fail',
    title: 'Primary content wrapped in <main> landmark',
    impact:
      'Assistive technology relies on <main> to let users jump directly past repetitive navigation.',
    count: hasMain ? 0 : 1,
    evidence: hasMain
      ? ['Detected <main> or role="main" landmark.']
      : ['No <main> element or role="main" found.'],
    fix_summary: 'Wrap the primary page body inside a single <main id="main-content"> element.',
  })

  // 11. Header / Nav landmarks (SC 1.3.1 A)
  const hasHeader =
    /<header\b/i.test(effectiveHtml) || /role\s*=\s*["']banner["']/i.test(effectiveHtml)
  const hasNav =
    /<nav\b/i.test(effectiveHtml) || /role\s*=\s*["']navigation["']/i.test(effectiveHtml)
  const missingLandmarks = [!hasHeader && '<header>', !hasNav && '<nav>'].filter(
    Boolean,
  ) as string[]
  pushCheck({
    id: 'landmark-nav-header',
    wcag: '1.3.1',
    level: 'A',
    principle: 'Perceivable',
    severity: 'moderate',
    status: missingLandmarks.length === 0 ? 'pass' : 'warning',
    title: 'Semantic <header> and <nav> landmarks present',
    impact:
      'Missing navigation landmarks forces keyboard and screen reader users to tab through every link blindly.',
    count: missingLandmarks.length,
    evidence:
      missingLandmarks.length === 0
        ? ['Semantic <header> and <nav> landmarks detected.']
        : [`Missing semantic landmark(s): ${missingLandmarks.join(', ')}`],
    fix_summary: 'Use native <header>, <nav aria-label="...">, and <footer> landmarks.',
  })

  // 12. Skip-to-content link (SC 2.4.1 A)
  const hasSkipLink =
    /<a\b[^>]*href\s*=\s*["']#[^"']+["'][^>]*>[\s\S]{0,60}?skip/i.test(effectiveHtml)
  pushCheck({
    id: 'skip-link',
    wcag: '2.4.1',
    level: 'A',
    principle: 'Operable',
    severity: 'moderate',
    status: hasSkipLink ? 'pass' : 'warning',
    title: 'Skip-to-main-content bypass link provided',
    impact:
      'Keyboard-only visitors must tab through the entire top navbar on every page without a skip link.',
    count: hasSkipLink ? 0 : 1,
    evidence: hasSkipLink
      ? ['Found keyboard skip link targeting an in-page anchor.']
      : ['No "Skip to main content" anchor link detected near top of document.'],
    fix_summary:
      'Add <a href="#main-content" class="skip-link">Skip to main content</a> as the first focusable link.',
  })

  // 13. Positive tabindex > 0 (SC 2.4.3 A)
  const positiveTabindex = [
    ...effectiveHtml.matchAll(/<[^>]*\btabindex\s*=\s*["']?([1-9]\d*)["']?[^>]*>/gi),
  ].map((m) => snippet(m[0]))
  pushCheck({
    id: 'tabindex-positive',
    wcag: '2.4.3',
    level: 'A',
    principle: 'Operable',
    severity: 'serious',
    status: positiveTabindex.length === 0 ? 'pass' : 'fail',
    title: 'No positive tabindex (> 0) disrupting focus order',
    impact:
      'Positive tabindex hijacks keyboard Tab order unpredictably and breaks visual reading sequence.',
    count: positiveTabindex.length,
    evidence: positiveTabindex.length
      ? positiveTabindex
      : ['No positive tabindex attributes found.'],
    fix_summary: 'Remove tabindex > 0; rely on natural DOM order and tabindex="0" or "-1" only.',
    offendingSample: positiveTabindex[0],
  })

  // 14. <iframe> title (SC 4.1.2 A)
  const iframeMatches = [...effectiveHtml.matchAll(/<iframe\b[^>]*>/gi)].map((m) => m[0])
  const untitledIframes = iframeMatches.filter((tag) => {
    const t = getAttr(tag, 'title')
    const ariaHidden = getAttr(tag, 'aria-hidden')?.toLowerCase()
    return ariaHidden !== 'true' && (!t || t.trim().length === 0)
  })
  pushCheck({
    id: 'iframe-title',
    wcag: '4.1.2',
    level: 'A',
    principle: 'Robust',
    severity: 'serious',
    status: untitledIframes.length === 0 ? 'pass' : 'fail',
    title: 'Embedded <iframe> elements have descriptive titles',
    impact:
      'Screen readers cannot describe embedded video players, maps, or review widgets without a title attribute.',
    count: untitledIframes.length,
    evidence:
      untitledIframes.length > 0
        ? untitledIframes.map((t) => snippet(t))
        : [`All ${iframeMatches.length} <iframe> element(s) are properly titled.`],
    fix_summary: 'Add title="Descriptive frame purpose" to every visible <iframe>.',
    offendingSample: untitledIframes[0],
  })

  // 15. Duplicate IDs (SC 4.1.1 / 4.1.2 A)
  const idCounts = new Map<string, number>()
  for (const m of effectiveHtml.matchAll(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
    const idVal = (m[1] ?? m[2] ?? '').trim()
    if (idVal) idCounts.set(idVal, (idCounts.get(idVal) ?? 0) + 1)
  }
  const dupIds = [...idCounts.entries()].filter(([, cnt]) => cnt > 1)
  pushCheck({
    id: 'duplicate-id',
    wcag: '4.1.2',
    level: 'A',
    principle: 'Robust',
    severity: 'serious',
    status: dupIds.length === 0 ? 'pass' : 'fail',
    title: 'All DOM id attributes are unique',
    impact:
      'Duplicate IDs break <label for>, aria-labelledby, aria-describedby, and in-page anchor links.',
    count: dupIds.length,
    evidence:
      dupIds.length > 0
        ? dupIds.map(([id, cnt]) => `Duplicate id="${id}" appears ${cnt} times`)
        : ['All detected id attributes are unique.'],
    fix_summary:
      'Rename duplicate id attributes so every element ID is unique within the document.',
  })

  // 16. Inline color contrast ratio check (SC 1.4.3 AA)
  const contrastFailures: string[] = []
  let firstContrastSample: string | undefined
  for (const m of effectiveHtml.matchAll(
    /<([a-z0-9]+)\b[^>]*\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi,
  )) {
    const style = m[2] ?? m[3] ?? ''
    const fgMatch = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(style)
    const bgMatch = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i.exec(style)
    if (fgMatch && bgMatch) {
      const colorTokenRe = /rgba?\([^)]+\)|#[0-9a-f]{3,8}\b|[a-z]+/i
      const fgRaw = colorTokenRe.exec(fgMatch[1]!.trim())?.[0] ?? ''
      const bgRaw = colorTokenRe.exec(bgMatch[1]!.trim())?.[0] ?? ''
      const res = evaluateWcagContrast(fgRaw, bgRaw)
      if (res && !res.aaNormal) {
        if (!firstContrastSample) firstContrastSample = snippet(m[0])
        contrastFailures.push(
          `<${m[1]}> contrast ${res.ratioFormatted} (${res.foreground} on ${res.background}) < 4.5:1 — try ${res.suggestedForegroundAA ?? '#0F172A'}`,
        )
      }
    }
  }
  pushCheck({
    id: 'inline-contrast',
    wcag: '1.4.3',
    level: 'AA',
    principle: 'Perceivable',
    severity: 'serious',
    status: contrastFailures.length === 0 ? 'pass' : 'fail',
    title: 'Inline text/background contrast meets 4.5:1 AA',
    impact:
      'Low-contrast copy is illegible for users with moderate vision loss, color deficiency, or mobile glare.',
    count: contrastFailures.length,
    evidence:
      contrastFailures.length > 0
        ? contrastFailures
        : ['No failing inline color/background-color contrast pairs detected.'],
    fix_summary: 'Darken foreground text or lighten background to reach >= 4.5:1.',
    offendingSample: firstContrastSample,
  })

  // 17. Focus outline suppression (SC 2.4.7 / 2.4.11 AA)
  const embeddedCssCombined = embeddedCssBlocks.join('\n')
  const focusRemovalMatches = [
    ...embeddedCssCombined.matchAll(/:focus\b[^{]*\{[^}]*outline\s*:\s*(?:none|0)\b[^}]*\}/gi),
    ...effectiveHtml.matchAll(/style\s*=\s*["'][^"']*outline\s*:\s*(?:none|0)\b[^"']*["']/gi),
  ].map((m) => snippet(m[0]))
  pushCheck({
    id: 'focus-outline-removed',
    wcag: '2.4.7',
    level: 'AA',
    principle: 'Operable',
    severity: 'serious',
    status: focusRemovalMatches.length === 0 ? 'pass' : 'fail',
    title: 'Keyboard focus indicator is not stripped',
    impact:
      'Removing outline: none hides which element has focus for keyboard-only and switch users.',
    count: focusRemovalMatches.length,
    evidence:
      focusRemovalMatches.length > 0
        ? focusRemovalMatches
        : ['No unsafe focus outline suppression detected in inline/embedded styles.'],
    fix_summary:
      'Replace outline: none with a visible :focus-visible ring (at least 2px solid high contrast).',
    offendingSample: focusRemovalMatches[0],
  })

  // 18. Valid ARIA roles & aria-hidden focusable trap (SC 4.1.2 A)
  const ariaIssues: string[] = []
  for (const m of effectiveHtml.matchAll(
    /<[^>]*\brole\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi,
  )) {
    const rawRole = (m[1] ?? m[2] ?? '').trim().toLowerCase()
    const tokens = rawRole.split(/\s+/).filter(Boolean)
    const invalid = tokens.filter((t) => !VALID_ARIA_ROLES.has(t))
    if (tokens.length === 0 || invalid.length > 0) {
      ariaIssues.push(`Invalid role="${rawRole}" on ${snippet(m[0], 70)}`)
    }
  }
  const hiddenFocusable = [
    ...effectiveHtml.matchAll(
      /<(\w+)\b[^>]*\baria-hidden\s*=\s*["']true["'][^>]*?(?<!\/)>(?:(?!<\/\1\b)[\s\S]){0,200}?<(?:(?:button|input|select|textarea)\b[^>]*|a\b[^>]*\bhref\s*=[^>]*)>/gi,
    ),
  ]
  for (const m of hiddenFocusable) {
    ariaIssues.push(`Focusable control nested inside aria-hidden="true": ${snippet(m[0], 75)}`)
  }
  pushCheck({
    id: 'aria-valid-roles',
    wcag: '4.1.2',
    level: 'A',
    principle: 'Robust',
    severity: 'serious',
    status: ariaIssues.length === 0 ? 'pass' : 'fail',
    title: 'Valid WAI-ARIA roles and no aria-hidden focus traps',
    impact:
      'Invalid ARIA roles or hiding focusable controls with aria-hidden="true" crashes screen reader expectations.',
    count: ariaIssues.length,
    evidence: ariaIssues.length
      ? ariaIssues
      : ['All detected ARIA roles and aria-hidden wrappers are valid.'],
    fix_summary:
      'Use valid WAI-ARIA 1.2 role tokens and never wrap interactive buttons/links in aria-hidden="true".',
    offendingSample: ariaIssues[0],
  })

  // 19. WCAG 2.2 Target Size Minimum 24x24px inline check (SC 2.5.8 AA)
  const smallTargets: string[] = []
  for (const m of effectiveHtml.matchAll(
    /<(button|a)\b[^>]*\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi,
  )) {
    const style = m[2] ?? m[3] ?? ''
    const wMatch = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(style)
    const hMatch = /(?:^|;)\s*height\s*:\s*(\d+(?:\.\d+)?)px/i.exec(style)
    const w = wMatch ? Number(wMatch[1]) : null
    const h = hMatch ? Number(hMatch[1]) : null
    if ((w !== null && w < 24) || (h !== null && h < 24)) {
      smallTargets.push(
        `Undersized target (${w ?? '?'}×${h ?? '?'}px < 24×24px): ${snippet(m[0], 75)}`,
      )
    }
  }
  pushCheck({
    id: 'target-size-hint',
    wcag: '2.5.8',
    level: 'AA',
    principle: 'Operable',
    severity: 'moderate',
    status: smallTargets.length === 0 ? 'pass' : 'fail',
    title: 'Interactive targets meet WCAG 2.2 24×24px minimum',
    impact:
      'Tiny buttons (< 24px) are hard to tap for users with tremors, large fingers, or mobile screens.',
    count: smallTargets.length,
    evidence: smallTargets.length
      ? smallTargets
      : ['No undersized (<24px) inline interactive targets detected.'],
    fix_summary:
      'Ensure clickable buttons and icon links have min-width: 24px; min-height: 24px (44×44px ideal).',
    offendingSample: smallTargets[0],
  })

  // 20. Media captions & Data table headers (SC 1.2.2 / 1.3.1 A)
  const mediaTableIssues: string[] = []
  for (const m of effectiveHtml.matchAll(/<video\b[^>]*>([\s\S]*?)<\/video>/gi)) {
    if (!/<track\b[^>]*kind\s*=\s*["']?(?:captions|subtitles)["']?/i.test(m[1] ?? '')) {
      mediaTableIssues.push(`Video missing <track kind="captions">: ${snippet(m[0], 75)}`)
    }
  }
  for (const m of effectiveHtml.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const inner = m[1] ?? ''
    const isPresentation = /role\s*=\s*["'](?:presentation|none)["']/i.test(m[0])
    if (!isPresentation && !/<th\b/i.test(inner)) {
      mediaTableIssues.push(`Data <table> missing <th> header cells: ${snippet(m[0], 75)}`)
    }
  }
  pushCheck({
    id: 'media-captions-table',
    wcag: '1.2.2',
    level: 'A',
    principle: 'Perceivable',
    severity: 'moderate',
    status: mediaTableIssues.length === 0 ? 'pass' : 'warning',
    title: 'Videos have captions and tables declare <th> headers',
    impact:
      'Deaf users require captions on video, and screen readers need <th> cells to announce table columns.',
    count: mediaTableIssues.length,
    evidence: mediaTableIssues.length
      ? mediaTableIssues
      : ['No uncaptioned videos or headerless data tables found.'],
    fix_summary:
      'Add <track kind="captions"> to <video> and <th scope="col"> headers to data tables.',
    offendingSample: mediaTableIssues[0],
  })

  const weights: Record<WcagSeverity, number> = {
    critical: 12,
    serious: 8,
    moderate: 4,
    minor: 2,
  }
  let deduction = 0
  const severityCounts: Record<WcagSeverity, number> = {
    critical: 0,
    serious: 0,
    moderate: 0,
    minor: 0,
  }
  let passedCount = 0
  let failedCount = 0
  let warningCount = 0

  for (const check of checks) {
    if (check.status === 'pass') {
      passedCount += 1
    } else if (check.status === 'fail') {
      failedCount += 1
      severityCounts[check.severity] += 1
      deduction += weights[check.severity]
    } else {
      warningCount += 1
      severityCounts[check.severity] += 1
      deduction += Math.ceil(weights[check.severity] * 0.5)
    }
  }

  const score = Math.max(0, Math.min(100, 100 - deduction))
  const grade: WcagGrade =
    score >= 92 ? 'A' : score >= 80 ? 'B' : score >= 65 ? 'C' : score >= 50 ? 'D' : 'F'
  const adaRisk: WcagAdaRisk =
    severityCounts.critical >= 2 || score < 55
      ? 'critical'
      : severityCounts.critical === 1 || score < 75
        ? 'high'
        : failedCount > 0 || warningCount > 2
          ? 'moderate'
          : 'low'

  const recommendations = checks
    .filter((c) => c.status !== 'pass')
    .sort((a, b) => {
      const rank: Record<WcagSeverity, number> = {
        critical: 0,
        serious: 1,
        moderate: 2,
        minor: 3,
      }
      return rank[a.severity] - rank[b.severity]
    })
    .slice(0, 6)
    .map(
      (c) =>
        `[${c.severity.toUpperCase()} · WCAG ${c.wcag} ${c.level}] ${c.title}: ${c.fix_summary}`,
    )

  if (recommendations.length === 0) {
    recommendations.push(
      'All 20 deterministic WCAG 2.2 AA structural checks passed. Next, run manual keyboard tab testing and screen reader verification.',
    )
  }

  const targetLabel = options.targetUrl ? options.targetUrl : 'HTML snippet'
  const summary =
    `Scanned ${targetLabel} against 20 WCAG 2.2 AA rules: ${score}/100 (Grade ${grade}, ${adaRisk.toUpperCase()} ADA risk). ` +
    `${passedCount} passed, ${failedCount} failed, ${warningCount} warnings.`

  return {
    operation_id: operationId,
    source_type: sourceType,
    target_url: options.targetUrl ?? null,
    page_title: pageTitle || targetLabel,
    score,
    grade,
    ada_risk: adaRisk,
    summary,
    word_count: wordCount,
    total_checks: checks.length,
    passed_count: passedCount,
    failed_count: failedCount,
    warning_count: warningCount,
    severity_counts: severityCounts,
    checks,
    recommendations,
    generated_at: new Date().toISOString(),
  }
}

/**
 * SSRF-hardened raw HTML fetcher reusing `assertSafePublicUrl`.
 * Uses `redirect: 'manual'` (Cloudflare Workers compatible) and validates every redirect hop.
 */
export async function fetchPublicHtmlForWcag(
  rawUrl: string,
  options: FetchHtmlForWcagOptions = {},
): Promise<FetchHtmlResult> {
  const trimmed = rawUrl.trim()
  const hasExplicitScheme =
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ||
    /^[a-z][a-z0-9+-]*:(?!\d+(?:[/?#]|$))/i.test(trimmed)
  const normalized = !trimmed || hasExplicitScheme ? trimmed : `https://${trimmed}`
  let currentUrl = assertSafePublicUrl(normalized, { allowHttp: true })
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 8000
  const maxBytes = options.maxBytes ?? 512 * 1024
  const maxRedirects = options.maxRedirects ?? 3
  const deadlineMs = Date.now() + timeoutMs

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remainingMs = deadlineMs - Date.now()
    if (remainingMs <= 0) {
      throw new Error(`Request timed out after ${timeoutMs}ms`)
    }
    const timed = createTimedAbort(remainingMs, options.signal)
    try {
      const res = await fetchFn(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: timed.signal,
        headers: {
          'User-Agent': options.userAgent ?? DEFAULT_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        },
      })

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        await cancelResponseQuietly(res)
        if (!location) {
          return {
            finalUrl: currentUrl.toString(),
            status: res.status,
            html: '',
          }
        }
        if (hop >= maxRedirects) {
          throw new Error('Too many redirects while fetching target URL.')
        }
        const nextUrl = new URL(location, currentUrl)
        currentUrl = assertSafePublicUrl(nextUrl, { allowHttp: true })
        continue
      }

      if (!res.ok) {
        await cancelResponseQuietly(res)
        throw new Error(`Target URL returned HTTP ${res.status}`)
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase()
      if (
        contentType &&
        !contentType.includes('html') &&
        !contentType.includes('xml') &&
        !contentType.includes('text/plain')
      ) {
        await cancelResponseQuietly(res)
        throw new Error(`Unsupported content type "${contentType}". Expected HTML document.`)
      }

      const html = await readTruncatedText(res, maxBytes, timed.signal)
      return {
        finalUrl: currentUrl.toString(),
        status: res.status,
        html,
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

  throw new Error('Too many redirects while fetching target URL.')
}

export async function runWcagScan(
  input: WcagScanInput,
  options: {
    operationId?: string
    fetchImpl?: FetchLike
    timeoutMs?: number
    maxBytes?: number
    userAgent?: string
    signal?: AbortSignal
  } = {},
): Promise<WcagAuditResult> {
  const operationId = options.operationId ?? generateOperationId('wcag')
  const urlStr = input.url?.trim() ?? ''
  const rawInput = input.input?.trim() ?? ''

  const looksLikeUrl =
    !urlStr && /^https?:\/\/[^\s]+$/i.test(rawInput) && !rawInput.includes('<')

  const targetUrl = urlStr || (looksLikeUrl ? rawInput : '')

  if (targetUrl) {
    const fetched = await fetchPublicHtmlForWcag(targetUrl, {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
      userAgent: options.userAgent,
      signal: options.signal,
    })
    return evaluateWcagHtml(fetched.html, {
      operationId,
      sourceType: 'url',
      targetUrl: fetched.finalUrl,
      mode: input.mode,
    })
  }

  return evaluateWcagHtml(rawInput, {
    operationId,
    sourceType: 'html',
    targetUrl: null,
    mode: input.mode,
  })
}
