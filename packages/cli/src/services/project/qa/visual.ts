import { withNormalizedCheckStatus } from '../../../core/envelope.js'
import {
  AGENT_TEXTAREA_MIN_HEIGHT_PX,
  AGENT_TOOL_OVERFLOW_TOLERANCE_PX,
  ELEMENT_OVERLAP_TOLERANCE_PX,
  MAX_HEADER_NAV_ITEMS,
  MIN_LARGE_TEXT_CONTRAST_RATIO,
  MIN_NORMAL_TEXT_CONTRAST_RATIO,
  MOBILE_MIN_TAP_TARGET_PX,
  TEXT_CLIP_TOLERANCE_PX,
  type HeaderGeometrySnapshot,
  type ShellGeometrySnapshot,
  type VisualBoundingBox,
  type VisualLayoutCheckFinding,
  type VisualLayoutDomSnapshot,
  type VisualLayoutEvaluationResult,
  type VisualWarningGroup,
  type ZeroJsDomSnapshot,
} from './types.js'

export function isLargeTextForContrast(fontSizePx?: number, fontWeight?: number): boolean {
  if (typeof fontSizePx !== 'number' || !Number.isFinite(fontSizePx)) {
    return false
  }
  if (fontSizePx >= 24) return true
  if (fontSizePx >= 18.66 && typeof fontWeight === 'number' && fontWeight >= 700) return true
  return false
}

export function requiredWcagContrastRatio(fontSizePx?: number, fontWeight?: number): number {
  return isLargeTextForContrast(fontSizePx, fontWeight)
    ? MIN_LARGE_TEXT_CONTRAST_RATIO
    : MIN_NORMAL_TEXT_CONTRAST_RATIO
}

interface RgbaColor {
  r: number
  g: number
  b: number
  a: number
}

function linearSrgbToSrgb255(c: number): number {
  const clamped = Math.max(0, Math.min(1, c))
  const gamma =
    clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055
  return Math.max(0, Math.min(255, gamma * 255))
}

function oklabToSrgb255(L: number, aLab: number, bLab: number): { r: number; g: number; b: number } {
  const l_ = L + 0.3963377774 * aLab + 0.2158037573 * bLab
  const m_ = L - 0.1055613458 * aLab - 0.0638541728 * bLab
  const s_ = L - 0.0894841775 * aLab - 1.291485548 * bLab

  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_

  const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s

  return {
    r: linearSrgbToSrgb255(rLin),
    g: linearSrgbToSrgb255(gLin),
    b: linearSrgbToSrgb255(bLin),
  }
}

function parseCssAlphaToken(token: string | undefined): number {
  if (token === undefined) return 1
  const t = token.trim()
  if (t === 'none') return 0
  const val = t.endsWith('%') ? parseFloat(t.slice(0, -1)) / 100 : parseFloat(t)
  return Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : Number.NaN
}

function parseCssHueDegrees(token: string): number {
  const t = token.trim()
  if (t === 'none') return 0
  if (t.endsWith('turn')) return parseFloat(t.slice(0, -4)) * 360
  if (t.endsWith('rad')) return (parseFloat(t.slice(0, -3)) * 180) / Math.PI
  if (t.endsWith('grad')) return parseFloat(t.slice(0, -4)) * 0.9
  if (t.endsWith('deg')) return parseFloat(t.slice(0, -3))
  return parseFloat(t)
}

export function parseCssColorToRgba(raw: string): RgbaColor | null {
  const s = raw.trim().toLowerCase()
  if (!s) return null
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }

  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16)
      const g = parseInt(hex[1]! + hex[1]!, 16)
      const b = parseInt(hex[2]! + hex[2]!, 16)
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1
      if ([r, g, b, a].every(Number.isFinite)) return { r, g, b, a }
      return null
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
      if ([r, g, b, a].every(Number.isFinite)) return { r, g, b, a }
      return null
    }
    return null
  }

  // CSS Color 4 oklch(L C H [/ A])
  const oklchMatch = /^oklch\(\s*([^)]+)\s*\)$/.exec(s)
  if (oklchMatch?.[1]) {
    const slashSplit = oklchMatch[1].split('/')
    if (slashSplit.length > 2) return null
    const coords = slashSplit[0]!.trim().split(/[\s,]+/).filter(Boolean)
    if (coords.length !== 3) return null
    const rawL = coords[0]!
    const rawC = coords[1]!
    const rawH = coords[2]!
    const L =
      rawL === 'none'
        ? 0
        : rawL.endsWith('%')
          ? parseFloat(rawL.slice(0, -1)) / 100
          : parseFloat(rawL)
    const C =
      rawC === 'none'
        ? 0
        : rawC.endsWith('%')
          ? (parseFloat(rawC.slice(0, -1)) / 100) * 0.4
          : parseFloat(rawC)
    const hDeg = parseCssHueDegrees(rawH)
    const a = parseCssAlphaToken(slashSplit[1])
    if (![L, C, hDeg, a].every(Number.isFinite)) return null
    const clampedL = Math.max(0, Math.min(1, L))
    const clampedC = Math.max(0, C)
    const hRad = (hDeg * Math.PI) / 180
    const rgb = oklabToSrgb255(clampedL, clampedC * Math.cos(hRad), clampedC * Math.sin(hRad))
    return { r: rgb.r, g: rgb.g, b: rgb.b, a }
  }

  // CSS Color 4 oklab(L a b [/ A])
  const oklabMatch = /^oklab\(\s*([^)]+)\s*\)$/.exec(s)
  if (oklabMatch?.[1]) {
    const slashSplit = oklabMatch[1].split('/')
    if (slashSplit.length > 2) return null
    const coords = slashSplit[0]!.trim().split(/[\s,]+/).filter(Boolean)
    if (coords.length !== 3) return null
    const rawL = coords[0]!
    const rawA = coords[1]!
    const rawB = coords[2]!
    const L =
      rawL === 'none'
        ? 0
        : rawL.endsWith('%')
          ? parseFloat(rawL.slice(0, -1)) / 100
          : parseFloat(rawL)
    const aLab =
      rawA === 'none'
        ? 0
        : rawA.endsWith('%')
          ? (parseFloat(rawA.slice(0, -1)) / 100) * 0.4
          : parseFloat(rawA)
    const bLab =
      rawB === 'none'
        ? 0
        : rawB.endsWith('%')
          ? (parseFloat(rawB.slice(0, -1)) / 100) * 0.4
          : parseFloat(rawB)
    const a = parseCssAlphaToken(slashSplit[1])
    if (![L, aLab, bLab, a].every(Number.isFinite)) return null
    const rgb = oklabToSrgb255(Math.max(0, Math.min(1, L)), aLab, bLab)
    return { r: rgb.r, g: rgb.g, b: rgb.b, a }
  }

  // CSS Color 4 color(srgb r g b [/ a]) and color(srgb-linear r g b [/ a])
  const colorFnMatch = /^color\(\s*(srgb|srgb-linear)\s+([^)]+)\s*\)$/.exec(s)
  if (colorFnMatch?.[1] && colorFnMatch[2]) {
    const space = colorFnMatch[1]
    const slashSplit = colorFnMatch[2].split('/')
    if (slashSplit.length > 2) return null
    const coords = slashSplit[0]!.trim().split(/[\s,]+/).filter(Boolean)
    if (coords.length !== 3) return null
    const parseUnitChan = (token: string): number => {
      if (token === 'none') return 0
      return token.endsWith('%') ? parseFloat(token.slice(0, -1)) / 100 : parseFloat(token)
    }
    const cR = parseUnitChan(coords[0]!)
    const cG = parseUnitChan(coords[1]!)
    const cB = parseUnitChan(coords[2]!)
    const a = parseCssAlphaToken(slashSplit[1])
    if (![cR, cG, cB, a].every(Number.isFinite)) return null
    if (space === 'srgb-linear') {
      return {
        r: linearSrgbToSrgb255(cR),
        g: linearSrgbToSrgb255(cG),
        b: linearSrgbToSrgb255(cB),
        a,
      }
    }
    return {
      r: Math.max(0, Math.min(255, cR * 255)),
      g: Math.max(0, Math.min(255, cG * 255)),
      b: Math.max(0, Math.min(255, cB * 255)),
      a,
    }
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/.exec(s)
  if (!rgbMatch?.[1]) return null
  const body = rgbMatch[1].replace(/\s*\/\s*/, ',').replace(/[\s,]+/g, ',')
  const parts = body.split(',').filter(Boolean)
  if (parts.length < 3) return null
  const parseChan = (token: string, isAlpha: boolean): number => {
    if (token === 'none') return 0
    if (token.endsWith('%')) {
      const pct = parseFloat(token.slice(0, -1))
      return isAlpha ? pct / 100 : (pct / 100) * 255
    }
    return parseFloat(token)
  }
  const r = parseChan(parts[0]!, false)
  const g = parseChan(parts[1]!, false)
  const b = parseChan(parts[2]!, false)
  const a = parts[3] !== undefined ? parseChan(parts[3], true) : 1
  if (![r, g, b, a].every(Number.isFinite)) return null
  return {
    r: Math.max(0, Math.min(255, r)),
    g: Math.max(0, Math.min(255, g)),
    b: Math.max(0, Math.min(255, b)),
    a: Math.max(0, Math.min(1, a)),
  }
}

function compositeRgbaOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const outA = fg.a + bg.a * (1 - fg.a)
  if (outA <= 0) return { r: 255, g: 255, b: 255, a: 0 }
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / outA,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / outA,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / outA,
    a: outA,
  }
}

function relativeLuminance(rgb: { r: number; g: number; b: number }): number {
  const toLinear = (c: number): number => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b)
}

export function compositeBackgroundLayers(
  layers: string[],
  canvas: RgbaColor = { r: 255, g: 255, b: 255, a: 1 },
): RgbaColor | null {
  if (!Array.isArray(layers) || layers.length === 0) return null
  let acc: RgbaColor = canvas
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const parsed = parseCssColorToRgba(layers[i]!)
    if (!parsed) return null
    acc = parsed.a >= 1 ? parsed : compositeRgbaOver(parsed, acc)
  }
  return acc
}

export function computeContrastRatio(fgColor: string, bgColor: string | string[]): number | null {
  const fg = parseCssColorToRgba(fgColor)
  if (!fg) return null
  const white: RgbaColor = { r: 255, g: 255, b: 255, a: 1 }
  let effectiveBg: RgbaColor | null
  if (Array.isArray(bgColor)) {
    effectiveBg = compositeBackgroundLayers(bgColor, white)
  } else {
    const bg = parseCssColorToRgba(bgColor)
    if (!bg) return null
    effectiveBg = bg.a < 1 ? compositeRgbaOver(bg, white) : bg
  }
  if (!effectiveBg) return null
  const effectiveFg = fg.a < 1 ? compositeRgbaOver(fg, effectiveBg) : fg
  const l1 = relativeLuminance(effectiveFg)
  const l2 = relativeLuminance(effectiveBg)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function roundPx(val: number): number {
  return Number.isFinite(val) ? Number(val.toFixed(1)) : 0
}

export function evaluateZeroJsSnapshot(snapshot: ZeroJsDomSnapshot): VisualLayoutCheckFinding {
  const effectiveClientWidth =
    typeof snapshot.documentClientWidth === 'number' && snapshot.documentClientWidth > 0
      ? snapshot.documentClientWidth
      : snapshot.viewportWidth
  const overflowPx = snapshot.documentScrollWidth - Math.max(snapshot.viewportWidth, effectiveClientWidth)
  const issues: string[] = []

  if (overflowPx > 1 || (typeof snapshot.headerOverflowPx === 'number' && snapshot.headerOverflowPx > 2)) {
    const px = Math.max(overflowPx, snapshot.headerOverflowPx ?? 0)
    issues.push(
      `horizontal overflow without JS (+${roundPx(px)}px, scrollWidth=${roundPx(snapshot.documentScrollWidth)}px > viewport=${snapshot.viewportWidth}px)`,
    )
  }

  if (snapshot.rawTextLength > 40 && !snapshot.hasStylesheets && snapshot.styledElementCount === 0) {
    issues.push(
      `unstyled raw-text SSR shell (${snapshot.rawTextLength} chars rendered with 0 stylesheets and 0 styled elements)`,
    )
  }

  if (
    snapshot.headerExists &&
    typeof snapshot.headerHeight === 'number' &&
    snapshot.headerHeight > snapshot.viewportHeight * 0.6
  ) {
    issues.push(
      `unconstrained pre-hydration header height (${roundPx(snapshot.headerHeight)}px > ${roundPx(snapshot.viewportHeight * 0.6)}px)`,
    )
  }

  if (issues.length > 0) {
    return {
      id: 'visual.zero_js_fouc',
      viewport: 'desktop',
      passed: false,
      status: 'fail',
      severity: 'error',
      selector: snapshot.hasSsrShell ? '.ssr-shell' : 'body',
      message: `Zero-JS pre-hydration FOUC detected on ${snapshot.path}: ${issues.join('; ')}`,
      details: {
        path: snapshot.path,
        viewport_width: snapshot.viewportWidth,
        viewport_height: snapshot.viewportHeight,
        document_scroll_width: roundPx(snapshot.documentScrollWidth),
        has_stylesheets: snapshot.hasStylesheets,
        has_ssr_shell: Boolean(snapshot.hasSsrShell),
        raw_text_length: snapshot.rawTextLength,
        styled_element_count: snapshot.styledElementCount,
        ...(typeof snapshot.headerHeight === 'number' ? { header_height_px: roundPx(snapshot.headerHeight) } : {}),
        issues,
      },
    }
  }

  return {
    id: 'visual.zero_js_fouc',
    viewport: 'desktop',
    passed: true,
    status: 'pass',
    severity: 'error',
    selector: snapshot.hasSsrShell ? '.ssr-shell' : 'body',
    message: `Zero-JS pre-hydration shell on ${snapshot.path} renders cleanly without FOUC or horizontal overflow.`,
    details: {
      path: snapshot.path,
      viewport_width: snapshot.viewportWidth,
      document_scroll_width: roundPx(snapshot.documentScrollWidth),
      has_stylesheets: snapshot.hasStylesheets,
      has_ssr_shell: Boolean(snapshot.hasSsrShell),
      styled_element_count: snapshot.styledElementCount,
    },
  }
}

const RAW_MARKDOWN_INLINE_CODE_RE =
  /(^|[^A-Za-z0-9])`([^\s`](?:[^`\r\n]{0,78}[^\s`])?)`(?=$|[^A-Za-z0-9])/g

const RAW_MARKDOWN_FENCE_RE = /(?:^|\s)```[a-z0-9_-]*(?:\s|$)/i

export function findRawMarkdownLeaks(text: string): string[] {
  if (!text || !text.includes('`')) return []
  const matches: string[] = []
  const seen = new Set<string>()
  const fenceMatch = RAW_MARKDOWN_FENCE_RE.exec(text)
  if (fenceMatch) {
    const token = fenceMatch[0].trim()
    seen.add(token)
    matches.push(token)
  }
  RAW_MARKDOWN_INLINE_CODE_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = RAW_MARKDOWN_INLINE_CODE_RE.exec(text)) !== null) {
    const token = `\`${m[2]!}\``
    if (!seen.has(token)) {
      seen.add(token)
      matches.push(token)
    }
    if (matches.length >= 10) break
  }
  return matches
}

export function evaluateVisualLayoutSnapshot(
  snapshot: VisualLayoutDomSnapshot,
): VisualLayoutEvaluationResult {
  const checks: VisualLayoutCheckFinding[] = []
  const failures: string[] = []
  const vpLabel =
    snapshot.viewport === 'mobile'
      ? 'Mobile'
      : snapshot.viewport === 'compact_desktop'
        ? 'Compact desktop'
        : 'Desktop'
  const effectiveClientWidth =
    typeof snapshot.documentClientWidth === 'number' && snapshot.documentClientWidth > 0
      ? snapshot.documentClientWidth
      : snapshot.viewportWidth
  const overflowByViewport = snapshot.documentScrollWidth > snapshot.viewportWidth + 1
  const overflowByClient = snapshot.documentScrollWidth > effectiveClientWidth + 1
  const horizontalOverflow = overflowByViewport || overflowByClient
  const culprits = (snapshot.overflowingElements ?? []).filter(
    (el) => el && typeof el.selector === 'string' && el.selector.trim().length > 0,
  )

  if (horizontalOverflow) {
    const topCulprit = culprits[0]
    const culpritSummary = topCulprit
      ? ` — overflowing element: ${topCulprit.selector} (right=${roundPx(topCulprit.rect.right)}px, width=${roundPx(topCulprit.rect.width)}px, +${roundPx(topCulprit.overflowPx)}px)`
      : ''
    const message = `${vpLabel} horizontal overflow detected at ${snapshot.viewportWidth}x${snapshot.viewportHeight} (scrollWidth=${roundPx(snapshot.documentScrollWidth)}px > clientWidth=${roundPx(effectiveClientWidth)}px)${culpritSummary}`
    checks.push({
      id: 'visual.horizontal_overflow',
      viewport: snapshot.viewport,
      passed: false,
      severity: 'error',
      selector: topCulprit?.selector ?? 'html',
      message,
      details: {
        viewport_width: snapshot.viewportWidth,
        viewport_height: snapshot.viewportHeight,
        document_scroll_width: roundPx(snapshot.documentScrollWidth),
        document_client_width: roundPx(effectiveClientWidth),
        overflowing_elements: culprits.slice(0, 5).map((c) => ({
          selector: c.selector,
          overflow_px: roundPx(c.overflowPx),
          rect: {
            left: roundPx(c.rect.left),
            top: roundPx(c.rect.top),
            right: roundPx(c.rect.right),
            bottom: roundPx(c.rect.bottom),
            width: roundPx(c.rect.width),
            height: roundPx(c.rect.height),
          },
        })),
      },
    })
    failures.push(message)
  } else {
    checks.push({
      id: 'visual.horizontal_overflow',
      viewport: snapshot.viewport,
      passed: true,
      severity: 'error',
      selector: 'html',
      message: `${vpLabel} horizontal layout fits within ${snapshot.viewportWidth}px viewport (scrollWidth=${roundPx(snapshot.documentScrollWidth)}px).`,
      details: {
        viewport_width: snapshot.viewportWidth,
        viewport_height: snapshot.viewportHeight,
        document_scroll_width: roundPx(snapshot.documentScrollWidth),
        document_client_width: roundPx(effectiveClientWidth),
      },
    })
  }

  const hasAgentData = Boolean(
    snapshot.hasAgentChat ||
      (snapshot.agentToolChildren && snapshot.agentToolChildren.length > 0) ||
      snapshot.agentOutputsToggle ||
      (snapshot.agentComposerTextareas && snapshot.agentComposerTextareas.length > 0),
  )

  if (hasAgentData) {
    // 1. Agent tool summary child horizontal clipping guard
    if (Array.isArray(snapshot.agentToolChildren) && snapshot.agentToolChildren.length > 0) {
      const clipped = snapshot.agentToolChildren
        .map((item) => {
          const rightOverflowPx = item.childRect.right - item.summaryRect.right
          const leftOverflowPx = item.summaryRect.left - item.childRect.left
          return { item, rightOverflowPx, leftOverflowPx }
        })
        .filter(
          ({ rightOverflowPx, leftOverflowPx }) =>
            rightOverflowPx > AGENT_TOOL_OVERFLOW_TOLERANCE_PX ||
            leftOverflowPx > AGENT_TOOL_OVERFLOW_TOLERANCE_PX,
        )

      if (clipped.length > 0) {
        const first = clipped[0]!
        const edgeDesc =
          first.rightOverflowPx > AGENT_TOOL_OVERFLOW_TOLERANCE_PX
            ? `right edge (${roundPx(first.item.childRect.right)}px > ${roundPx(first.item.summaryRect.right)}px, +${roundPx(first.rightOverflowPx)}px)`
            : `left edge (${roundPx(first.item.childRect.left)}px < ${roundPx(first.item.summaryRect.left)}px, -${roundPx(first.leftOverflowPx)}px)`
        const message = `${vpLabel} agent tool summary child clipped: ${first.item.childSelector} overflows ${first.item.summarySelector} ${edgeDesc}`
        checks.push({
          id: 'visual.agent_tool_summary_clip',
          viewport: snapshot.viewport,
          passed: false,
          severity: 'error',
          selector: first.item.childSelector,
          message,
          details: {
            tolerance_px: AGENT_TOOL_OVERFLOW_TOLERANCE_PX,
            violations: clipped.slice(0, 5).map(({ item, rightOverflowPx, leftOverflowPx }) => ({
              summary_selector: item.summarySelector,
              summary_rect: item.summaryRect,
              child_selector: item.childSelector,
              child_rect: item.childRect,
              overflow_right_px: roundPx(rightOverflowPx),
              overflow_left_px: roundPx(leftOverflowPx),
            })),
          },
        })
        failures.push(message)
      } else {
        checks.push({
          id: 'visual.agent_tool_summary_clip',
          viewport: snapshot.viewport,
          passed: true,
          severity: 'error',
          selector: '.agent-tool__summary',
          message: `${vpLabel} agent tool summary children (${snapshot.agentToolChildren.length}) fit within container bounds.`,
          details: { checked_count: snapshot.agentToolChildren.length },
        })
      }
    }

    // 2. Agent outputs drawer toggle & aria-expanded parity guard
    if (snapshot.agentOutputsToggle) {
      const toggle = snapshot.agentOutputsToggle
      const toggleIssues: string[] = []
      const expectedInitialAria = toggle.initialDrawerVisible ? 'true' : 'false'

      if (toggle.initialAriaExpanded !== expectedInitialAria) {
        toggleIssues.push(
          `initial aria-expanded="${toggle.initialAriaExpanded ?? 'null'}" does not match ${toggle.drawerSelector} visible=${toggle.initialDrawerVisible}`,
        )
      }

      if (toggle.interactionTested || toggle.afterToggleClickDrawerVisible !== undefined) {
        if (toggle.afterToggleClickDrawerVisible === toggle.initialDrawerVisible) {
          toggleIssues.push(
            `clicking ${toggle.toggleSelector} did not change ${toggle.drawerSelector} visibility (remained visible=${toggle.initialDrawerVisible})`,
          )
        } else if (
          toggle.afterToggleClickAriaExpanded !== undefined &&
          toggle.afterToggleClickAriaExpanded !== String(toggle.afterToggleClickDrawerVisible)
        ) {
          toggleIssues.push(
            `after clicking ${toggle.toggleSelector}, aria-expanded="${toggle.afterToggleClickAriaExpanded ?? 'null'}" did not match visible=${toggle.afterToggleClickDrawerVisible}`,
          )
        }
      }

      if (toggle.closeSelector && toggle.afterCloseClickDrawerVisible !== undefined) {
        if (toggle.afterCloseClickDrawerVisible !== false) {
          toggleIssues.push(
            `clicking ${toggle.closeSelector} did not close ${toggle.drawerSelector} (remained visible=true)`,
          )
        } else if (
          toggle.afterCloseClickAriaExpanded !== undefined &&
          toggle.afterCloseClickAriaExpanded !== 'false'
        ) {
          toggleIssues.push(
            `after clicking ${toggle.closeSelector}, ${toggle.toggleSelector} aria-expanded="${toggle.afterCloseClickAriaExpanded ?? 'null'}" (expected "false")`,
          )
        }
      }

      if (toggleIssues.length > 0) {
        const message = `${vpLabel} agent outputs drawer toggle mismatch (${toggle.toggleSelector}): ${toggleIssues.join('; ')}`
        checks.push({
          id: 'visual.agent_outputs_drawer_toggle',
          viewport: snapshot.viewport,
          passed: false,
          severity: 'error',
          selector: toggle.toggleSelector,
          message,
          details: {
            toggle_selector: toggle.toggleSelector,
            drawer_selector: toggle.drawerSelector,
            close_selector: toggle.closeSelector ?? null,
            initial_aria_expanded: toggle.initialAriaExpanded,
            initial_drawer_visible: toggle.initialDrawerVisible,
            after_toggle_aria_expanded: toggle.afterToggleClickAriaExpanded ?? null,
            after_toggle_drawer_visible: toggle.afterToggleClickDrawerVisible ?? null,
            after_close_aria_expanded: toggle.afterCloseClickAriaExpanded ?? null,
            after_close_drawer_visible: toggle.afterCloseClickDrawerVisible ?? null,
            issues: toggleIssues,
          },
        })
        failures.push(message)
      } else {
        checks.push({
          id: 'visual.agent_outputs_drawer_toggle',
          viewport: snapshot.viewport,
          passed: true,
          severity: 'error',
          selector: toggle.toggleSelector,
          message: `${vpLabel} agent outputs drawer toggle (${toggle.toggleSelector}) aria-expanded and visibility match.`,
          details: {
            toggle_selector: toggle.toggleSelector,
            drawer_selector: toggle.drawerSelector,
            initial_aria_expanded: toggle.initialAriaExpanded,
            initial_drawer_visible: toggle.initialDrawerVisible,
            interaction_tested: Boolean(toggle.interactionTested),
          },
        })
      }
    }

    // 3. Agent composer <textarea> height, horizontal overflow, and placeholder clipping guard
    if (Array.isArray(snapshot.agentComposerTextareas) && snapshot.agentComposerTextareas.length > 0) {
      const textareaViolations: Array<{
        selector: string
        reasons: string[]
        clientHeight: number
        scrollHeight: number
        clientWidth: number
        scrollWidth: number
        rect?: VisualBoundingBox
      }> = []

      for (const ta of snapshot.agentComposerTextareas) {
        const reasons: string[] = []
        if (ta.clientHeight < AGENT_TEXTAREA_MIN_HEIGHT_PX) {
          reasons.push(
            `clientHeight=${roundPx(ta.clientHeight)}px < ${AGENT_TEXTAREA_MIN_HEIGHT_PX}px minimum`,
          )
        }
        if (ta.scrollWidth > ta.clientWidth + 1) {
          reasons.push(
            `horizontal overflow (scrollWidth=${roundPx(ta.scrollWidth)}px > clientWidth=${roundPx(ta.clientWidth)}px)`,
          )
        }
        if (ta.isEmpty && ta.hasPlaceholder && ta.scrollHeight > ta.clientHeight + 2) {
          reasons.push(
            `placeholder clipped vertically (scrollHeight=${roundPx(ta.scrollHeight)}px > clientHeight=${roundPx(ta.clientHeight)}px)`,
          )
        }
        if (reasons.length > 0) {
          textareaViolations.push({
            selector: ta.selector,
            reasons,
            clientHeight: roundPx(ta.clientHeight),
            scrollHeight: roundPx(ta.scrollHeight),
            clientWidth: roundPx(ta.clientWidth),
            scrollWidth: roundPx(ta.scrollWidth),
            ...(ta.rect ? { rect: ta.rect } : {}),
          })
        }
      }

      if (textareaViolations.length > 0) {
        const first = textareaViolations[0]!
        const message = `${vpLabel} agent composer textarea layout issue (${first.selector}): ${first.reasons.join('; ')}`
        checks.push({
          id: 'visual.agent_composer_textarea',
          viewport: snapshot.viewport,
          passed: false,
          severity: 'error',
          selector: first.selector,
          message,
          details: {
            min_height_px: AGENT_TEXTAREA_MIN_HEIGHT_PX,
            violations: textareaViolations,
          },
        })
        failures.push(message)
      } else {
        checks.push({
          id: 'visual.agent_composer_textarea',
          viewport: snapshot.viewport,
          passed: true,
          severity: 'error',
          selector: snapshot.agentComposerTextareas[0]!.selector,
          message: `${vpLabel} agent composer textarea (${snapshot.agentComposerTextareas.length}) meets height and overflow requirements.`,
          details: {
            checked_count: snapshot.agentComposerTextareas.length,
            min_height_px: AGENT_TEXTAREA_MIN_HEIGHT_PX,
          },
        })
      }
    }
  }

  // Universal layout check 1: visual.element_overlap (interactive/nav items in <header>, <nav>, [role="toolbar"])
  if (Array.isArray(snapshot.interactiveElements)) {
    const visibleItems = snapshot.interactiveElements.filter(
      (item) =>
        item &&
        typeof item.selector === 'string' &&
        item.rect &&
        item.rect.width > 0 &&
        item.rect.height > 0,
    )
    const overlaps: Array<{
      a_selector: string
      a_text?: string
      a_rect: VisualBoundingBox
      b_selector: string
      b_text?: string
      b_rect: VisualBoundingBox
      overlap_width_px: number
      overlap_height_px: number
    }> = []

    for (let i = 0; i < visibleItems.length; i++) {
      const a = visibleItems[i]!
      for (let j = i + 1; j < visibleItems.length; j++) {
        const b = visibleItems[j]!
        if (
          (typeof a.id === 'number' && Array.isArray(b.ancestorIds) && b.ancestorIds.includes(a.id)) ||
          (typeof b.id === 'number' && Array.isArray(a.ancestorIds) && a.ancestorIds.includes(b.id))
        ) {
          continue
        }
        const overlapWidth = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left)
        const overlapHeight = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top)
        if (
          overlapWidth > ELEMENT_OVERLAP_TOLERANCE_PX &&
          overlapHeight > ELEMENT_OVERLAP_TOLERANCE_PX
        ) {
          overlaps.push({
            a_selector: a.selector,
            ...(a.text ? { a_text: a.text } : {}),
            a_rect: {
              left: roundPx(a.rect.left),
              top: roundPx(a.rect.top),
              right: roundPx(a.rect.right),
              bottom: roundPx(a.rect.bottom),
              width: roundPx(a.rect.width),
              height: roundPx(a.rect.height),
            },
            b_selector: b.selector,
            ...(b.text ? { b_text: b.text } : {}),
            b_rect: {
              left: roundPx(b.rect.left),
              top: roundPx(b.rect.top),
              right: roundPx(b.rect.right),
              bottom: roundPx(b.rect.bottom),
              width: roundPx(b.rect.width),
              height: roundPx(b.rect.height),
            },
            overlap_width_px: roundPx(overlapWidth),
            overlap_height_px: roundPx(overlapHeight),
          })
        }
      }
    }

    if (overlaps.length > 0) {
      const first = overlaps[0]!
      const labelA = first.a_text ? `${first.a_selector} ("${first.a_text}")` : first.a_selector
      const labelB = first.b_text ? `${first.b_selector} ("${first.b_text}")` : first.b_selector
      const rectStr = (r: VisualBoundingBox) =>
        `[${r.left},${r.top},${r.right},${r.bottom} ${r.width}x${r.height}]`
      const message = `${vpLabel} interactive element overlap at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${labelA} ${rectStr(first.a_rect)} overlaps ${labelB} ${rectStr(first.b_rect)} by ${first.overlap_width_px}px×${first.overlap_height_px}px`
      checks.push({
        id: 'visual.element_overlap',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'error',
        selector: first.a_selector,
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          tolerance_px: ELEMENT_OVERLAP_TOLERANCE_PX,
          overlap_count: overlaps.length,
          overlaps: overlaps.slice(0, 10),
        },
      })
      failures.push(message)
    } else {
      checks.push({
        id: 'visual.element_overlap',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'error',
        selector: 'header, nav, [role="toolbar"]',
        message: `${vpLabel} interactive/nav elements (${visibleItems.length}) have zero bounding-box overlaps at ${snapshot.viewportWidth}x${snapshot.viewportHeight}.`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          checked_count: visibleItems.length,
        },
      })
    }
  }

  // Universal layout check 2: visual.text_clip (unintended horizontal text clipping on buttons/nav links)
  if (Array.isArray(snapshot.textClipElements)) {
    const clipViolations: Array<{
      selector: string
      text?: string
      scroll_width: number
      client_width: number
      clip_px: number
      overflow_x: string
      text_overflow: string
      rect?: VisualBoundingBox
    }> = []

    for (const item of snapshot.textClipElements) {
      if (!item || typeof item.selector !== 'string') continue
      if (item.clientWidth <= 0) continue
      const overflowX = (item.overflowX ?? '').trim().toLowerCase()
      const textOverflow = (item.textOverflow ?? '').trim().toLowerCase()
      if (textOverflow === 'ellipsis' || overflowX === 'auto' || overflowX === 'scroll') {
        continue
      }
      const clipPx = item.scrollWidth - item.clientWidth
      if (clipPx > TEXT_CLIP_TOLERANCE_PX) {
        clipViolations.push({
          selector: item.selector,
          ...(item.text ? { text: item.text } : {}),
          scroll_width: roundPx(item.scrollWidth),
          client_width: roundPx(item.clientWidth),
          clip_px: roundPx(clipPx),
          overflow_x: overflowX || 'visible',
          text_overflow: textOverflow || 'clip',
          ...(item.rect ? { rect: item.rect } : {}),
        })
      }
    }

    if (clipViolations.length > 0) {
      const first = clipViolations[0]!
      const label = first.text ? `${first.selector} ("${first.text}")` : first.selector
      const message = `${vpLabel} nav/button text clipped at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${label} (scrollWidth=${first.scroll_width}px > clientWidth=${first.client_width}px, +${first.clip_px}px)`
      checks.push({
        id: 'visual.text_clip',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'error',
        selector: first.selector,
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          tolerance_px: TEXT_CLIP_TOLERANCE_PX,
          violation_count: clipViolations.length,
          violations: clipViolations.slice(0, 10),
        },
      })
      failures.push(message)
    } else {
      checks.push({
        id: 'visual.text_clip',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'error',
        selector: 'header a, header button, nav a, nav button',
        message: `${vpLabel} nav links & buttons (${snapshot.textClipElements.length}) have zero unintended text clipping.`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          checked_count: snapshot.textClipElements.length,
        },
      })
    }
  }

  // Universal layout check 3: visual.broken_images (visible <img> with complete && naturalWidth === 0)
  if (Array.isArray(snapshot.images)) {
    const visibleImages = snapshot.images.filter((img) => {
      if (!img || typeof img.selector !== 'string') return false
      if (img.visible === false) return false
      if (img.rect && (img.rect.width <= 0 || img.rect.height <= 0)) return false
      return true
    })
    const brokenImages = visibleImages
      .filter((img) => img.complete && img.naturalWidth === 0)
      .map((img) => ({
        selector: img.selector,
        src: img.src,
        ...(img.alt ? { alt: img.alt } : {}),
        ...(img.rect ? { rect: img.rect } : {}),
      }))

    if (brokenImages.length > 0) {
      const first = brokenImages[0]!
      const message = `${vpLabel} broken image detected at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${first.selector} (src="${first.src || '(empty)'}", naturalWidth=0)`
      checks.push({
        id: 'visual.broken_images',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'error',
        selector: first.selector,
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          broken_count: brokenImages.length,
          broken_images: brokenImages.slice(0, 10),
        },
      })
      failures.push(message)
    } else {
      checks.push({
        id: 'visual.broken_images',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'error',
        selector: 'img',
        message: `${vpLabel} visible images (${visibleImages.length}) loaded with non-zero naturalWidth.`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          checked_count: visibleImages.length,
        },
      })
    }
  }

  // Universal layout check 4: visual.low_contrast (WCAG AA 4.5:1 for normal text <18pt/<24px non-bold, 3.0:1 for large text)
  if (Array.isArray(snapshot.contrastElements)) {
    const violations: Array<{
      selector: string
      text?: string
      color: string
      background_color: string
      background_layers?: string[]
      contrast_ratio: number
      min_ratio: number
      is_large_text: boolean
      font_size_px?: number
      font_weight?: number
      rect?: VisualBoundingBox
    }> = []
    let checkedCount = 0

    for (const item of snapshot.contrastElements) {
      if (!item || typeof item.selector !== 'string' || !item.color) continue
      const hasLayers = Array.isArray(item.backgroundLayers) && item.backgroundLayers.length > 0
      if (!hasLayers && !item.backgroundColor) continue
      const ratio = hasLayers
        ? computeContrastRatio(item.color, item.backgroundLayers!)
        : computeContrastRatio(item.color, item.backgroundColor)
      if (ratio === null) continue
      checkedCount += 1
      const isLarge = isLargeTextForContrast(item.fontSizePx, item.fontWeight)
      const minRatio = requiredWcagContrastRatio(item.fontSizePx, item.fontWeight)
      if (ratio < minRatio) {
        let effectiveBgStr = item.backgroundColor
        if (hasLayers) {
          const composited = compositeBackgroundLayers(item.backgroundLayers!)
          if (composited) {
            effectiveBgStr = `rgb(${Math.round(composited.r)}, ${Math.round(composited.g)}, ${Math.round(composited.b)})`
          }
        }
        violations.push({
          selector: item.selector,
          ...(item.text ? { text: item.text } : {}),
          color: item.color,
          background_color: effectiveBgStr,
          ...(hasLayers && item.backgroundLayers!.length > 1
            ? { background_layers: item.backgroundLayers }
            : {}),
          contrast_ratio: Math.floor(ratio * 100) / 100,
          min_ratio: minRatio,
          is_large_text: isLarge,
          ...(typeof item.fontSizePx === 'number' ? { font_size_px: item.fontSizePx } : {}),
          ...(typeof item.fontWeight === 'number' ? { font_weight: item.fontWeight } : {}),
          ...(item.rect ? { rect: item.rect } : {}),
        })
      }
    }

    if (violations.length > 0) {
      const first = violations[0]!
      const label = first.text ? `${first.selector} ("${first.text}")` : first.selector
      const message = `${vpLabel} low text/background contrast at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${label} has WCAG contrast ratio ${first.contrast_ratio.toFixed(2)}:1 (< ${first.min_ratio}:1, color=${first.color}, bg=${first.background_color})`
      checks.push({
        id: 'visual.low_contrast',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'error',
        selector: first.selector,
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          min_ratio: first.min_ratio,
          min_normal_ratio: MIN_NORMAL_TEXT_CONTRAST_RATIO,
          min_large_ratio: MIN_LARGE_TEXT_CONTRAST_RATIO,
          checked_count: checkedCount,
          violation_count: violations.length,
          violations: violations.slice(0, 10),
        },
      })
      failures.push(message)
    } else {
      checks.push({
        id: 'visual.low_contrast',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'error',
        selector: 'a, button, [role="button"], [class*="badge"], p, li, h1, h2, h3',
        message: `${vpLabel} visible text/controls (${checkedCount}) meet WCAG AA contrast ratio (>= ${MIN_NORMAL_TEXT_CONTRAST_RATIO}:1 normal / >= ${MIN_LARGE_TEXT_CONTRAST_RATIO}:1 large).`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          min_ratio: MIN_NORMAL_TEXT_CONTRAST_RATIO,
          min_normal_ratio: MIN_NORMAL_TEXT_CONTRAST_RATIO,
          min_large_ratio: MIN_LARGE_TEXT_CONTRAST_RATIO,
          checked_count: checkedCount,
        },
      })
    }
  }

  // Universal layout check 5: visual.raw_markdown_leak (literal Markdown backticks rendered in visible prose)
  if (Array.isArray(snapshot.proseTextNodes)) {
    const violations: Array<{
      selector: string
      tokens: string[]
      excerpt: string
      tag_name?: string
      rect?: VisualBoundingBox
    }> = []
    for (const node of snapshot.proseTextNodes) {
      if (!node || typeof node.text !== 'string') continue
      const tokens = findRawMarkdownLeaks(node.text)
      if (tokens.length > 0) {
        violations.push({
          selector: node.selector,
          tokens,
          excerpt: node.text.trim().slice(0, 120),
          ...(node.tagName ? { tag_name: node.tagName } : {}),
          ...(node.rect ? { rect: node.rect } : {}),
        })
      }
    }

    if (violations.length > 0) {
      const first = violations[0]!
      const sampleTokens = first.tokens.slice(0, 3).join(', ')
      const message = `${vpLabel} raw Markdown backtick leak at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${violations.length} visible prose node(s) contain literal Markdown syntax (e.g. ${first.selector} has ${sampleTokens})`
      checks.push({
        id: 'visual.raw_markdown_leak',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'error',
        selector: first.selector,
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          checked_count: snapshot.proseTextNodes.length,
          violation_count: violations.length,
          violations: violations.slice(0, 15),
        },
      })
      failures.push(message)
    } else {
      checks.push({
        id: 'visual.raw_markdown_leak',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'error',
        selector: 'body',
        message: `${vpLabel} visible prose contains no literal Markdown backtick leaks.`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          checked_count: snapshot.proseTextNodes.length,
        },
      })
    }
  }

  // Universal layout check 6: visual.mobile_tap_targets (warning for interactive controls <36px on mobile)
  if (
    (snapshot.viewport === 'mobile' || snapshot.viewportWidth <= 480) &&
    Array.isArray(snapshot.tapTargets)
  ) {
    const violations: Array<{
      selector: string
      text?: string
      tag_name?: string
      width: number
      height: number
      rect: VisualBoundingBox
    }> = []
    let checkedCount = 0
    for (const target of snapshot.tapTargets) {
      if (!target) continue
      const isCheckboxOrRadio =
        target.tagName?.toLowerCase() === 'input' &&
        (target.inputType?.toLowerCase() === 'checkbox' ||
          target.inputType?.toLowerCase() === 'radio')
      const effectiveRect =
        isCheckboxOrRadio &&
        target.labelRect &&
        target.labelRect.width > 0 &&
        target.labelRect.height > 0
          ? target.labelRect
          : target.rect
      if (!effectiveRect || effectiveRect.width <= 0 || effectiveRect.height <= 0) continue
      checkedCount += 1
      if (
        effectiveRect.height < MOBILE_MIN_TAP_TARGET_PX ||
        effectiveRect.width < MOBILE_MIN_TAP_TARGET_PX
      ) {
        violations.push({
          selector: target.selector,
          ...(target.text ? { text: target.text } : {}),
          ...(target.tagName ? { tag_name: target.tagName } : {}),
          width: effectiveRect.width,
          height: effectiveRect.height,
          rect: effectiveRect,
        })
      }
    }

    if (violations.length > 0) {
      const first = violations[0]!
      const label = first.text ? `${first.selector} ("${first.text}")` : first.selector
      const message = `${vpLabel} tap target size warning at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${violations.length} interactive control(s) smaller than ${MOBILE_MIN_TAP_TARGET_PX}px (e.g. ${label} is ${first.width}x${first.height}px)`
      checks.push({
        id: 'visual.mobile_tap_targets',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'warning',
        selector: first.selector,
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          min_size_px: MOBILE_MIN_TAP_TARGET_PX,
          checked_count: checkedCount,
          violation_count: violations.length,
          violations: violations.slice(0, 15),
        },
      })
    } else {
      checks.push({
        id: 'visual.mobile_tap_targets',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'warning',
        selector: 'a, button, input, select',
        message: `${vpLabel} interactive tap targets (${checkedCount}) meet >= ${MOBILE_MIN_TAP_TARGET_PX}px minimum size.`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          min_size_px: MOBILE_MIN_TAP_TARGET_PX,
          checked_count: checkedCount,
        },
      })
    }
  }

  // Universal layout check 7: visual.header_nav_density (warning when visible <header> links/buttons > 8)
  if (Array.isArray(snapshot.headerNavItems)) {
    const itemCount = snapshot.headerNavItems.length
    if (itemCount > MAX_HEADER_NAV_ITEMS) {
      const sampleLabels = snapshot.headerNavItems
        .slice(0, 5)
        .map((item) => (item.text ? `"${item.text}"` : item.selector))
        .join(', ')
      const message = `${vpLabel} header nav density warning at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${itemCount} visible interactive links/buttons in <header> (> ${MAX_HEADER_NAV_ITEMS} recommended max; e.g. ${sampleLabels})`
      checks.push({
        id: 'visual.header_nav_density',
        viewport: snapshot.viewport,
        passed: false,
        severity: 'warning',
        selector: 'header',
        message,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          max_items: MAX_HEADER_NAV_ITEMS,
          item_count: itemCount,
          items: snapshot.headerNavItems.slice(0, 20),
        },
      })
    } else {
      checks.push({
        id: 'visual.header_nav_density',
        viewport: snapshot.viewport,
        passed: true,
        severity: 'warning',
        selector: 'header',
        message: `${vpLabel} header nav density (${itemCount} visible interactive items) is within <= ${MAX_HEADER_NAV_ITEMS} limit.`,
        details: {
          viewport_width: snapshot.viewportWidth,
          viewport_height: snapshot.viewportHeight,
          max_items: MAX_HEADER_NAV_ITEMS,
          item_count: itemCount,
        },
      })
    }
  }

  // Universal layout check 8: visual.above_the_fold_primary (warning when primary form/pricing card starts below viewport height)
  if (
    Array.isArray(snapshot.primaryAboveFoldCandidates) &&
    snapshot.primaryAboveFoldCandidates.length > 0
  ) {
    const validCandidates = snapshot.primaryAboveFoldCandidates
      .filter((c) => c?.rect && c.rect.width > 0 && c.rect.height > 0)
      .sort((a, b) => a.rect.top - b.rect.top)
    if (validCandidates.length > 0) {
      const topmost = validCandidates[0]!
      if (topmost.rect.top >= snapshot.viewportHeight) {
        const label = topmost.text ? `${topmost.selector} ("${topmost.text}")` : topmost.selector
        const message = `${vpLabel} primary ${topmost.kind} below the fold at ${snapshot.viewportWidth}x${snapshot.viewportHeight}: ${label} starts at y=${topmost.rect.top}px (>= viewport height ${snapshot.viewportHeight}px)`
        checks.push({
          id: 'visual.above_the_fold_primary',
          viewport: snapshot.viewport,
          passed: false,
          severity: 'warning',
          selector: topmost.selector,
          message,
          details: {
            viewport_width: snapshot.viewportWidth,
            viewport_height: snapshot.viewportHeight,
            topmost_kind: topmost.kind,
            topmost_top_px: topmost.rect.top,
            candidate_count: validCandidates.length,
            candidates: validCandidates.slice(0, 10),
          },
        })
      } else {
        checks.push({
          id: 'visual.above_the_fold_primary',
          viewport: snapshot.viewport,
          passed: true,
          severity: 'warning',
          selector: topmost.selector,
          message: `${vpLabel} primary ${topmost.kind} (${topmost.selector}) starts above the fold at y=${topmost.rect.top}px (< ${snapshot.viewportHeight}px).`,
          details: {
            viewport_width: snapshot.viewportWidth,
            viewport_height: snapshot.viewportHeight,
            topmost_kind: topmost.kind,
            topmost_top_px: topmost.rect.top,
            candidate_count: validCandidates.length,
          },
        })
      }
    }
  }

  return {
    passed: failures.length === 0,
    horizontal_overflow: horizontalOverflow,
    checks: withNormalizedCheckStatus(checks),
    failures,
  }
}

/**
 * Cross-route desktop header stability check (`visual.cross_route_header_shift`).
 * Catches horizontal header/nav left-margin jumps when switching routes (e.g. `/` vs `/manage`
 * or `/pricing`), including proactive `container_max_width` mismatches even on narrow viewports.
 */
export function evaluateCrossRouteHeaderAlignment(
  pages: ReadonlyArray<{
    path: string
    header_geometry?: HeaderGeometrySnapshot | null
  }>,
  opts?: { maxShiftPx?: number; maxHeightDeltaPx?: number },
): VisualLayoutCheckFinding | null {
  const maxShiftPx = opts?.maxShiftPx ?? 4
  const maxHeightDeltaPx = opts?.maxHeightDeltaPx ?? 2
  const withHeader = pages.filter(
    (p) =>
      p.header_geometry &&
      (p.header_geometry.brand_left_px !== null ||
        p.header_geometry.nav_left_px !== null ||
        p.header_geometry.container_max_width !== null),
  )
  if (withHeader.length < 2) return null

  const ref = withHeader[0]!
  const refGeo = ref.header_geometry!
  const mismatches: Array<{
    reference_path: string
    path: string
    brand_left_delta_px: number | null
    nav_left_delta_px: number | null
    height_delta_px: number | null
    reference_max_width: string | null
    container_max_width: string | null
    reason: string
  }> = []

  for (const page of withHeader.slice(1)) {
    const geo = page.header_geometry!
    const brandDelta =
      refGeo.brand_left_px !== null && geo.brand_left_px !== null
        ? Math.round(Math.abs(geo.brand_left_px - refGeo.brand_left_px) * 10) / 10
        : null
    const navDelta =
      refGeo.nav_left_px !== null && geo.nav_left_px !== null
        ? Math.round(Math.abs(geo.nav_left_px - refGeo.nav_left_px) * 10) / 10
        : null
    const heightDelta =
      refGeo.header_height_px !== null && geo.header_height_px !== null
        ? Math.round(Math.abs(geo.header_height_px - refGeo.header_height_px) * 10) / 10
        : null
    const maxWidthDiff =
      Boolean(refGeo.container_max_width && geo.container_max_width) &&
      refGeo.container_max_width !== geo.container_max_width

    const reasons: string[] = []
    if (brandDelta !== null && brandDelta > maxShiftPx) {
      reasons.push(`brand left shifted by ${brandDelta}px (${refGeo.brand_left_px}px -> ${geo.brand_left_px}px)`)
    }
    if (navDelta !== null && navDelta > maxShiftPx) {
      reasons.push(`nav left shifted by ${navDelta}px (${refGeo.nav_left_px}px -> ${geo.nav_left_px}px)`)
    }
    if (heightDelta !== null && heightDelta > maxHeightDeltaPx) {
      reasons.push(`header height changed by ${heightDelta}px (${refGeo.header_height_px}px -> ${geo.header_height_px}px)`)
    }
    if (maxWidthDiff) {
      reasons.push(
        `header container max-width differs (${refGeo.container_max_width} vs ${geo.container_max_width})`,
      )
    }

    if (reasons.length > 0) {
      mismatches.push({
        reference_path: ref.path,
        path: page.path,
        brand_left_delta_px: brandDelta,
        nav_left_delta_px: navDelta,
        height_delta_px: heightDelta,
        reference_max_width: refGeo.container_max_width,
        container_max_width: geo.container_max_width,
        reason: reasons.join('; '),
      })
    }
  }

  if (mismatches.length > 0) {
    const first = mismatches[0]!
    return {
      id: 'visual.cross_route_header_shift',
      viewport: 'desktop',
      passed: false,
      status: 'fail',
      severity: 'error',
      selector: 'header',
      message: `Cross-route header alignment shift between ${first.reference_path} and ${first.path}: ${first.reason}. Unify SiteHeader/SiteFooter/<main> container max-width across routes and add \`html { scrollbar-gutter: stable; }\`.`,
      details: {
        reference_path: ref.path,
        checked_routes: withHeader.map((p) => p.path),
        max_shift_px: maxShiftPx,
        mismatches,
      },
    }
  }

  return {
    id: 'visual.cross_route_header_shift',
    viewport: 'desktop',
    passed: true,
    status: 'pass',
    severity: 'error',
    selector: 'header',
    message: `Cross-route header alignment is consistent across ${withHeader.length} routes (${withHeader.map((p) => p.path).join(', ')}).`,
    details: {
      reference_path: ref.path,
      checked_routes: withHeader.map((p) => p.path),
      brand_left_px: refGeo.brand_left_px,
      nav_left_px: refGeo.nav_left_px,
      container_max_width: refGeo.container_max_width,
    },
  }
}

/**
 * Cross-route desktop shell / `<main>` / `<aside>` layout shift check (`visual.cross_route_shell_shift`).
 * Compares routes sharing the same shell archetype (both without `<aside>` or both with `<aside>`)
 * so legitimate archetype switches (e.g., full-bleed landing without `<main>` vs app view, or
 * sidebar-backed workspace vs centered marketing route) never false-positive, while catching
 * IntakeChase-style `/` vs `/manage` left-spacing or container `max-width` jumps automatically.
 */
export function evaluateCrossRouteShellAlignment(
  pages: ReadonlyArray<{
    path: string
    shell_geometry?: ShellGeometrySnapshot | null
  }>,
  opts?: { maxShiftPx?: number },
): VisualLayoutCheckFinding | null {
  const maxShiftPx = opts?.maxShiftPx ?? 16
  const withMain = pages.filter(
    (p): p is { path: string; shell_geometry: ShellGeometrySnapshot } =>
      Boolean(p.shell_geometry && p.shell_geometry.main_left_px !== null),
  )
  if (withMain.length < 2) return null

  const groups = (
    [
      {
        archetype: 'no_aside' as const,
        pages: withMain.filter((p) => !p.shell_geometry.aside_present),
      },
      {
        archetype: 'with_aside' as const,
        pages: withMain.filter((p) => p.shell_geometry.aside_present),
      },
    ] satisfies Array<{
      archetype: 'no_aside' | 'with_aside'
      pages: Array<{ path: string; shell_geometry: ShellGeometrySnapshot }>
    }>
  ).filter((g) => g.pages.length >= 2)

  if (groups.length === 0) return null

  const checkedRoutes: string[] = []
  const mismatches: Array<{
    archetype: 'no_aside' | 'with_aside'
    reference_path: string
    path: string
    main_left_delta_px: number | null
    reference_main_left_px: number | null
    main_left_px: number | null
    reference_main_max_width: string | null
    main_max_width: string | null
    reference_header_max_width: string | null
    header_container_max_width: string | null
    aside_left_delta_px: number | null
    aside_width_delta_px: number | null
    reason: string
  }> = []

  for (const group of groups) {
    const ref = group.pages[0]!
    const refGeo = ref.shell_geometry
    checkedRoutes.push(...group.pages.map((p) => p.path))

    for (const page of group.pages.slice(1)) {
      const geo = page.shell_geometry
      const mainLeftDelta =
        refGeo.main_left_px !== null && geo.main_left_px !== null
          ? Math.round(Math.abs(geo.main_left_px - refGeo.main_left_px) * 10) / 10
          : null
      const mainMaxWidthDiff =
        Boolean(refGeo.main_max_width && geo.main_max_width) &&
        refGeo.main_max_width !== geo.main_max_width
      const headerMaxWidthDiff =
        Boolean(refGeo.header_container_max_width && geo.header_container_max_width) &&
        refGeo.header_container_max_width !== geo.header_container_max_width
      const asideLeftDelta =
        group.archetype === 'with_aside' &&
        refGeo.aside_left_px !== null &&
        geo.aside_left_px !== null
          ? Math.round(Math.abs(geo.aside_left_px - refGeo.aside_left_px) * 10) / 10
          : null
      const asideWidthDelta =
        group.archetype === 'with_aside' &&
        refGeo.aside_width_px !== null &&
        geo.aside_width_px !== null
          ? Math.round(Math.abs(geo.aside_width_px - refGeo.aside_width_px) * 10) / 10
          : null

      const reasons: string[] = []
      if (mainLeftDelta !== null && mainLeftDelta > maxShiftPx) {
        reasons.push(
          `<main> left offset shifted by ${mainLeftDelta}px (${refGeo.main_left_px}px -> ${geo.main_left_px}px)`,
        )
      }
      if (mainMaxWidthDiff) {
        reasons.push(
          `<main> container max-width differs (${refGeo.main_max_width} vs ${geo.main_max_width})`,
        )
      }
      if (headerMaxWidthDiff) {
        reasons.push(
          `<header> inner container max-width differs (${refGeo.header_container_max_width} vs ${geo.header_container_max_width})`,
        )
      }
      if (asideLeftDelta !== null && asideLeftDelta > maxShiftPx) {
        reasons.push(
          `<aside> left offset shifted by ${asideLeftDelta}px (${refGeo.aside_left_px}px -> ${geo.aside_left_px}px)`,
        )
      }
      if (asideWidthDelta !== null && asideWidthDelta > maxShiftPx) {
        reasons.push(
          `<aside> width changed by ${asideWidthDelta}px (${refGeo.aside_width_px}px -> ${geo.aside_width_px}px)`,
        )
      }

      if (reasons.length > 0) {
        mismatches.push({
          archetype: group.archetype,
          reference_path: ref.path,
          path: page.path,
          main_left_delta_px: mainLeftDelta,
          reference_main_left_px: refGeo.main_left_px,
          main_left_px: geo.main_left_px,
          reference_main_max_width: refGeo.main_max_width,
          main_max_width: geo.main_max_width,
          reference_header_max_width: refGeo.header_container_max_width,
          header_container_max_width: geo.header_container_max_width,
          aside_left_delta_px: asideLeftDelta,
          aside_width_delta_px: asideWidthDelta,
          reason: reasons.join('; '),
        })
      }
    }
  }

  if (mismatches.length > 0) {
    const first = mismatches[0]!
    return {
      id: 'visual.cross_route_shell_shift',
      viewport: 'desktop',
      passed: false,
      status: 'fail',
      severity: 'error',
      selector: 'main',
      message: `Cross-route shell/<main> layout shift between ${first.reference_path} and ${first.path} (${first.archetype}): ${first.reason}. Unify shared layout shell container max-width and padding across routes.`,
      details: {
        checked_routes: checkedRoutes,
        max_shift_px: maxShiftPx,
        mismatches,
      },
    }
  }

  return {
    id: 'visual.cross_route_shell_shift',
    viewport: 'desktop',
    passed: true,
    status: 'pass',
    severity: 'error',
    selector: 'main',
    message: `Cross-route shell/<main> alignment is consistent across ${checkedRoutes.length} routes (${checkedRoutes.join(', ')}).`,
    details: {
      checked_routes: checkedRoutes,
      max_shift_px: maxShiftPx,
      archetypes: groups.map((g) => ({
        archetype: g.archetype,
        reference_path: g.pages[0]!.path,
        routes: g.pages.map((p) => p.path),
        main_left_px: g.pages[0]!.shell_geometry.main_left_px,
        main_max_width: g.pages[0]!.shell_geometry.main_max_width,
      })),
    },
  }
}

/**
 * Groups repeated failing visual warnings by rule (pages/viewports listed once) and emits one
 * notice per failing warning rule. Passing checks are never included in `warning_summary`
 * (zero failing warnings => `summary: []`); per-page details stay in `visual_layout_checks`.
 */
export function mergeVisualWarnings(
  checks: ReadonlyArray<Pick<VisualLayoutCheckFinding, 'id' | 'viewport' | 'passed' | 'status' | 'severity' | 'message' | 'details'>>,
): { summary: VisualWarningGroup[]; notices: string[] } {
  const groups = new Map<string, VisualWarningGroup>()
  for (const chk of checks) {
    const failingWarning = !chk.passed && (chk.severity === 'warning' || chk.status === 'warn')
    if (!failingWarning) continue
    const path = typeof chk.details?.path === 'string' ? chk.details.path : '/'
    let group = groups.get(chk.id)
    if (!group) {
      group = {
        id: chk.id,
        count: 0,
        pages: [],
        viewports: [],
        message: chk.message,
      }
      groups.set(chk.id, group)
    }
    group.count += 1
    if (!group.pages.includes(path)) group.pages.push(path)
    if (!group.viewports.includes(chk.viewport)) group.viewports.push(chk.viewport)
  }
  const summary: VisualWarningGroup[] = []
  const notices: string[] = []
  for (const group of groups.values()) {
    summary.push(group)
    notices.push(
      group.pages.length > 1
        ? `[${group.id}] ${group.message} (repeated ${group.count}x on ${group.pages.length} page(s): ${group.pages.join(', ')}; per-page details in visual_layout_checks)`
        : group.count > 1
          ? `[${group.id}] ${group.message} (repeated ${group.count}x on ${group.pages[0] ?? '/'} across ${group.viewports.join(', ')}; per-page details in visual_layout_checks)`
          : `[${group.id}] ${group.message}`,
    )
  }
  return { summary, notices }
}
