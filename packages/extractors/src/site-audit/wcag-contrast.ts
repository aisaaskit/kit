/**
 * Pure WCAG 2.1 / 2.2 Color Contrast & Relative Luminance utilities.
 * Edge-safe, zero external dependencies.
 */

export interface RgbColor {
  r: number
  g: number
  b: number
}

export interface ContrastResult {
  foreground: string
  background: string
  ratio: number
  ratioFormatted: string
  aaNormal: boolean
  aaLarge: boolean
  aaaNormal: boolean
  aaaLarge: boolean
  uiComponents: boolean
  suggestedForegroundAA: string | null
  suggestedForegroundAAA: string | null
}

export interface WcagPassOptions {
  /** Large text: >= 18pt (24px) regular or >= 14pt (18.67px) bold. */
  largeText?: boolean
  /** Graphical objects & UI components (WCAG 2.1/2.2 SC 1.4.11, AA 3:1). */
  uiComponent?: boolean
}

const NAMED_COLORS: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  gray: '#808080',
  grey: '#808080',
  lightgray: '#d3d3d3',
  lightgrey: '#d3d3d3',
  darkgray: '#a9a9a9',
  silver: '#c0c0c0',
  navy: '#000080',
  teal: '#008080',
  orange: '#ffa500',
  purple: '#800080',
  maroon: '#800000',
  olive: '#808000',
  cyan: '#00ffff',
  magenta: '#ff00ff',
  transparent: '',
}

export function parseCssColor(raw: string): RgbColor | null {
  const cleaned = raw.trim().toLowerCase().replace(/!important/g, '').trim()
  if (!cleaned) return null
  const named = NAMED_COLORS[cleaned]
  const value = named !== undefined ? named : cleaned
  if (!value) return null

  const hex3 = /^#([0-9a-f]{3})$/i.exec(value)
  if (hex3) {
    const [r, g, b] = hex3[1]!.split('').map((c) => Number.parseInt(c + c, 16))
    return { r: r!, g: g!, b: b! }
  }
  const hex4 = /^#([0-9a-f]{4})$/i.exec(value)
  if (hex4) {
    const [r, g, b, a] = hex4[1]!.split('').map((c) => Number.parseInt(c + c, 16))
    if (a! < 255) return null
    return { r: r!, g: g!, b: b! }
  }
  const hex6 = /^#([0-9a-f]{6})$/i.exec(value)
  if (hex6) {
    const h = hex6[1]!
    return {
      r: Number.parseInt(h.slice(0, 2), 16),
      g: Number.parseInt(h.slice(2, 4), 16),
      b: Number.parseInt(h.slice(4, 6), 16),
    }
  }
  const hex8 = /^#([0-9a-f]{8})$/i.exec(value)
  if (hex8) {
    const h = hex8[1]!
    const a = Number.parseInt(h.slice(6, 8), 16)
    if (a < 255) return null
    return {
      r: Number.parseInt(h.slice(0, 2), 16),
      g: Number.parseInt(h.slice(2, 4), 16),
      b: Number.parseInt(h.slice(4, 6), 16),
    }
  }
  const rgbMatch =
    /^rgba?\(\s*(\d{1,3})(?:\s*,\s*|\s+)(\d{1,3})(?:\s*,\s*|\s+)(\d{1,3})(?:\s*[,/]\s*([0-9]*\.?[0-9]+%?))?\s*\)$/.exec(
      value,
    )
  if (rgbMatch) {
    if (rgbMatch[4] !== undefined) {
      const rawAlpha = rgbMatch[4]
      const alpha = rawAlpha.endsWith('%')
        ? Number.parseFloat(rawAlpha.slice(0, -1)) / 100
        : Number.parseFloat(rawAlpha)
      if (!Number.isFinite(alpha) || alpha < 1) {
        return null
      }
    }
    return {
      r: Math.min(255, Number(rgbMatch[1])),
      g: Math.min(255, Number(rgbMatch[2])),
      b: Math.min(255, Number(rgbMatch[3])),
    }
  }
  return null
}

export function rgbToHex({ r, g, b }: RgbColor): string {
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase()
}

/**
 * WCAG 2.1 / 2.2 relative luminance (0.0 for pure black to 1.0 for pure white).
 */
export function relativeLuminance({ r, g, b }: RgbColor): number {
  const channel = (c: number) => {
    const clamped = Math.max(0, Math.min(255, c))
    const s = clamped / 255
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

export function contrastRatioFromRgb(fg: RgbColor, bg: RgbColor): number {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

/**
 * Computes WCAG contrast ratio between two RGB colors or CSS color strings.
 * Returns `null` if either CSS color string cannot be parsed.
 */
export function contrastRatio(fg: RgbColor, bg: RgbColor): number
export function contrastRatio(fg: string | RgbColor, bg: string | RgbColor): number | null
export function contrastRatio(fg: string | RgbColor, bg: string | RgbColor): number | null {
  const fgRgb = typeof fg === 'string' ? parseCssColor(fg) : fg
  const bgRgb = typeof bg === 'string' ? parseCssColor(bg) : bg
  if (!fgRgb || !bgRgb) return null
  return contrastRatioFromRgb(fgRgb, bgRgb)
}

/**
 * Checks whether a WCAG contrast ratio passes Level AA:
 * - Normal text: >= 4.5:1 (SC 1.4.3)
 * - Large text or UI components: >= 3.0:1 (SC 1.4.3 / SC 1.4.11)
 */
export function passesWcagAA(ratio: number, options: WcagPassOptions = {}): boolean {
  if (!Number.isFinite(ratio)) return false
  const threshold = options.largeText || options.uiComponent ? 3.0 : 4.5
  return ratio >= threshold
}

/**
 * Checks whether a WCAG contrast ratio passes Level AAA:
 * - Normal text: >= 7.0:1 (SC 1.4.6)
 * - Large text: >= 4.5:1 (SC 1.4.6)
 */
export function passesWcagAAA(ratio: number, options: Pick<WcagPassOptions, 'largeText'> = {}): boolean {
  if (!Number.isFinite(ratio)) return false
  const threshold = options.largeText ? 4.5 : 7.0
  return ratio >= threshold
}

function findNearestCompliantColor(
  fg: RgbColor,
  bg: RgbColor,
  targetRatio: number,
): string | null {
  if (contrastRatioFromRgb(fg, bg) >= targetRatio) return rgbToHex(fg)
  const bgLum = relativeLuminance(bg)
  const searchDirection = (towardsWhite: boolean): { hex: string; steps: number } | null => {
    for (let step = 1; step <= 100; step += 1) {
      const t = step / 100
      const candidate: RgbColor = {
        r: towardsWhite ? fg.r + (255 - fg.r) * t : fg.r * (1 - t),
        g: towardsWhite ? fg.g + (255 - fg.g) * t : fg.g * (1 - t),
        b: towardsWhite ? fg.b + (255 - fg.b) * t : fg.b * (1 - t),
      }
      if (contrastRatioFromRgb(candidate, bg) >= targetRatio) {
        return { hex: rgbToHex(candidate), steps: step }
      }
    }
    return null
  }
  const dark = searchDirection(false)
  const light = searchDirection(true)
  if (dark && light) {
    return dark.steps <= light.steps ? dark.hex : light.hex
  }
  if (dark) return dark.hex
  if (light) return light.hex
  return bgLum > 0.5 ? '#000000' : '#FFFFFF'
}

export function evaluateWcagContrast(fgInput: string, bgInput: string): ContrastResult | null {
  const fg = parseCssColor(fgInput)
  const bg = parseCssColor(bgInput)
  if (!fg || !bg) return null

  const ratio = contrastRatioFromRgb(fg, bg)
  const rounded = Math.round(ratio * 100) / 100

  return {
    foreground: rgbToHex(fg),
    background: rgbToHex(bg),
    ratio: rounded,
    ratioFormatted: `${rounded.toFixed(2)}:1`,
    aaNormal: passesWcagAA(ratio),
    aaLarge: passesWcagAA(ratio, { largeText: true }),
    aaaNormal: passesWcagAAA(ratio),
    aaaLarge: passesWcagAAA(ratio, { largeText: true }),
    uiComponents: passesWcagAA(ratio, { uiComponent: true }),
    suggestedForegroundAA: passesWcagAA(ratio) ? null : findNearestCompliantColor(fg, bg, 4.5),
    suggestedForegroundAAA: passesWcagAAA(ratio) ? null : findNearestCompliantColor(fg, bg, 7.0),
  }
}
