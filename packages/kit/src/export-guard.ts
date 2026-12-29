/**
 * `@aisaaskit/kit/export-guard` — Formula-safe RFC 4180 CSV export, exact integer-cent
 * currency helpers, and uniform Free -> Pro export truncation / upgrade-prompt guards.
 *
 * Zero external dependencies; identical behavior across Browser, Cloudflare Workers, and Node 22+.
 */

export const CSV_FORMULA_PREFIX_RE = /^(?:[=+\-@\t\r\n]|[\s\u00A0]+[=+\-@\t\r\n])/
export const SIGNED_NUMERIC_RE = /^-?\d+(?:\.\d+)?$/
export const SIGNED_FORMATTED_NUMERIC_RE =
  /^-(?:[$£€¥₹₩]|(?:US|CA|AU|NZ|HK|SG|MX|A|C)\$)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/
export const DEFAULT_FREE_EXPORT_MAX_ROWS = 50

export interface NeutralizeCsvCellOptions {
  /**
   * Preserve pure signed numeric values (e.g. `-42.50`) without prefixing a leading
   * apostrophe so accounting/financial spreadsheets retain numeric types.
   * Formula strings like `-1+1` or `-SUM(A1)` are still neutralized.
   * Defaults to `false` (strict OWASP neutralization of all leading `=`, `+`, `-`, `@`, `\t`, `\r`).
   */
  allowSignedNumbers?: boolean
}

export interface EscapeCsvFieldOptions extends NeutralizeCsvCellOptions {
  delimiter?: string
  neutralizeFormulas?: boolean
}

export interface SerializeSafeCsvOptions extends NeutralizeCsvCellOptions {
  /** Field delimiter (default `','`). */
  delimiter?: string
  /** Prepend UTF-8 BOM (`\uFEFF`) for legacy Excel compatibility (default `false`). */
  includeBom?: boolean
  /** Line terminator per RFC 4180 (default `'\r\n'`). */
  lineEnding?: '\r\n' | '\n'
  /** Apply formula-injection neutralization to cells (default `true`). */
  neutralizeFormulas?: boolean
  /** Apply formula-injection neutralization to header cells as well (default `true`). */
  neutralizeHeaders?: boolean
}

export interface FormatMoneyCentsOptions {
  /** Locale forwarded to `Intl.NumberFormat` (default `'en-US'`). */
  locale?: string
  /** Placeholder returned for `null`, `undefined`, or non-finite values (default `'—'`). */
  nullPlaceholder?: string
}

export type ExportTier =
  | 'free'
  | 'trial'
  | 'pro_preview'
  | 'anonymous'
  | 'pro'
  | 'pro_monthly'
  | 'pro_annual'
  | 'lifetime'
  | 'team'
  | 'business'
  | 'enterprise'
  | (string & {})

export interface TierExportCapOptions {
  tier: ExportTier
  /** Maximum rows exported on free/trial tiers (default `50`). */
  freeMaxRows?: number
  /** Maximum rows exported on paid/Pro tiers (default uncapped / `Infinity`). */
  proMaxRows?: number
  /** Human-readable plural unit label for `upgradePrompt` (default `'rows'`). */
  unitLabel?: string
  /** Optional upgrade URL included in result and `upgradePrompt`. */
  upgradeUrl?: string
  /** Optional full dataset count if `items` was already pre-sliced upstream. */
  totalCount?: number
}

export interface TierExportCapResult<T> {
  items: T[]
  totalCount: number
  exportedCount: number
  truncated: boolean
  remainingCount: number
  cap: number | null
  tier: string
  upgradeUrl?: string
  upgradePrompt: string | null
}

const PAID_TIERS = new Set([
  'pro',
  'pro_monthly',
  'pro_annual',
  'lifetime',
  'team',
  'business',
  'enterprise',
])

/**
 * Neutralizes spreadsheet formula injection (CSV Injection / DDE) by prefixing a
 * single quote (`'`) whenever a cell starts with `=`, `+`, `-`, `@`, `\t`, `\r`, `\n`
 * (or leading whitespace / NBSP immediately followed by any formula trigger).
 *
 * Raw finite JS numbers (including negative numbers like `-42.5`) are preserved
 * without a leading apostrophe since a finite number cannot encode an Excel formula.
 */
export function neutralizeCsvCell(
  value: unknown,
  options: NeutralizeCsvCellOptions = {},
): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Object.is(value, -0) ? '0' : String(value)
  }
  const str = String(value)
  if (str.length === 0) return ''
  if (
    options.allowSignedNumbers &&
    (SIGNED_NUMERIC_RE.test(str) || SIGNED_FORMATTED_NUMERIC_RE.test(str))
  ) {
    return str
  }
  if (CSV_FORMULA_PREFIX_RE.test(str)) {
    return `'${str}`
  }
  return str
}

/**
 * Applies optional formula neutralization followed by strict RFC 4180 field quoting.
 */
export function escapeCsvField(
  value: unknown,
  options: EscapeCsvFieldOptions = {},
): string {
  const delimiter = options.delimiter ?? ','
  const str =
    options.neutralizeFormulas !== false
      ? neutralizeCsvCell(value, { allowSignedNumbers: options.allowSignedNumbers })
      : value === null || value === undefined
        ? ''
        : String(value)

  if (
    str.includes(delimiter) ||
    str.includes('"') ||
    str.includes('\n') ||
    str.includes('\r')
  ) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

/**
 * Serializes tabular data to RFC 4180 CSV with formula-injection neutralization
 * and optional UTF-8 BOM. Supports both positional rows (`unknown[][]`) and
 * keyed record rows (`Record<string, unknown>[]` mapped by header name).
 */
export function serializeSafeCsv(
  headers: readonly unknown[],
  rows: readonly (readonly unknown[] | Record<string, unknown>)[],
  options: SerializeSafeCsvOptions = {},
): string {
  const delimiter = options.delimiter ?? ','
  const lineEnding = options.lineEnding ?? '\r\n'
  const neutralizeFormulas = options.neutralizeFormulas !== false
  const neutralizeHeaders = options.neutralizeHeaders !== false && neutralizeFormulas
  const headerKeys = headers.map((h) => (h === null || h === undefined ? '' : String(h)))

  const lines: string[] = [
    headerKeys
      .map((h) =>
        escapeCsvField(h, {
          delimiter,
          neutralizeFormulas: neutralizeHeaders,
          allowSignedNumbers: options.allowSignedNumbers,
        }),
      )
      .join(delimiter),
  ]

  for (const row of rows) {
    const cells: unknown[] = Array.isArray(row)
      ? row
      : headerKeys.map((key) =>
          Object.prototype.hasOwnProperty.call(row, key)
            ? (row as Record<string, unknown>)[key]
            : undefined,
        )
    lines.push(
      cells
        .map((cell) =>
          escapeCsvField(cell, {
            delimiter,
            neutralizeFormulas,
            allowSignedNumbers: options.allowSignedNumbers,
          }),
        )
        .join(delimiter),
    )
  }

  const body = lines.join(lineEnding)
  return options.includeBom ? `\uFEFF${body}` : body
}

/**
 * Converts a major-unit monetary amount (e.g. `19.99`) to exact integer cents (`1999`),
 * avoiding IEEE-754 floating-point drift and `-0`.
 */
export function toCents(amount: number | string): number {
  const numeric = typeof amount === 'string' ? Number(amount.trim()) : amount
  if (!Number.isFinite(numeric)) return 0
  // Nudge away from binary float half-cent artifacts (e.g. 1.005 * 100 = 100.49999999999999)
  const scaled = numeric * 100
  const adjusted = scaled + Math.sign(scaled) * 1e-9
  const rounded = Math.round(adjusted)
  return Object.is(rounded, -0) ? 0 : rounded
}

/**
 * Converts integer cents (e.g. `1999`) back to major-unit currency (`19.99`).
 */
export function fromCents(cents: number): number {
  if (!Number.isFinite(cents)) return 0
  const out = Math.round(cents) / 100
  return Object.is(out, -0) ? 0 : out
}

const FALLBACK_CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  GBP: '£',
  EUR: '€',
  INR: '₹',
  ZAR: 'R',
  CAD: 'CA$',
  AUD: 'A$',
  JPY: '¥',
  CNY: '¥',
  KRW: '₩',
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
])

/**
 * Formats an integer minor-unit amount as a localized currency string
 * (e.g. `1999, 'USD'` -> `'$19.99'`, `1500, 'JPY'` -> `'¥1,500'`).
 */
export function formatMoneyCents(
  cents: number | null | undefined,
  currency = 'USD',
  options: FormatMoneyCentsOptions = {},
): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) {
    return options.nullPlaceholder ?? '—'
  }
  const code = (currency || 'USD').trim().toUpperCase() || 'USD'
  const isZeroDecimal = ZERO_DECIMAL_CURRENCIES.has(code)
  const fractionDigits = isZeroDecimal ? 0 : 2
  const rounded = Math.round(cents)
  const major = isZeroDecimal ? (Object.is(rounded, -0) ? 0 : rounded) : fromCents(cents)
  const locale = options.locale ?? 'en-US'

  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: code,
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    }).format(major)
  } catch {
    const symbol = FALLBACK_CURRENCY_SYMBOLS[code] ?? `${code} `
    const sign = major < 0 ? '-' : ''
    const formatted = Math.abs(major).toLocaleString(locale, {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    })
    return `${sign}${symbol}${formatted}`
  }
}

/**
 * Enforces a uniform Free -> Pro export cap across SaaS tools using a fail-closed
 * paid-tier whitelist (`pro`, `team`, `business`, `enterprise`) and returns
 * deterministic truncation metadata plus a ready-to-render upgrade prompt.
 */
export function applyTierExportCap<T>(
  items: readonly T[],
  options: TierExportCapOptions,
): TierExportCapResult<T> {
  const normalizedTier = (options.tier ?? 'free').trim().toLowerCase()
  const isPaidTier = PAID_TIERS.has(normalizedTier)
  const unitLabel = options.unitLabel?.trim() || 'rows'

  let cap: number | null
  if (!isPaidTier) {
    const rawFree = options.freeMaxRows
    if (rawFree === undefined || !Number.isFinite(rawFree)) {
      cap = DEFAULT_FREE_EXPORT_MAX_ROWS
    } else {
      cap = Math.max(0, Math.floor(rawFree))
    }
  } else {
    const rawPro = options.proMaxRows
    if (rawPro === undefined || !Number.isFinite(rawPro)) {
      cap = null
    } else {
      cap = Math.max(0, Math.floor(rawPro))
    }
  }

  const totalCount =
    options.totalCount !== undefined && Number.isFinite(options.totalCount)
      ? Math.max(items.length, Math.floor(options.totalCount))
      : items.length

  const exportedItems = cap !== null ? items.slice(0, cap) : [...items]
  const exportedCount = exportedItems.length
  const remainingCount = Math.max(0, totalCount - exportedCount)
  const truncated = remainingCount > 0

  let upgradePrompt: string | null = null
  if (truncated) {
    const urlSuffix = options.upgradeUrl?.trim() ? ` (${options.upgradeUrl.trim()})` : ''
    if (isPaidTier) {
      const planLabel = options.tier.trim() || normalizedTier
      upgradePrompt = `Exported ${exportedCount} of ${totalCount} ${unitLabel} on the ${planLabel} plan (${remainingCount} ${unitLabel} remaining). Upgrade your plan or contact support for higher export limits${urlSuffix}.`
    } else {
      const planLabel = !normalizedTier || normalizedTier === 'free' ? 'Free' : options.tier.trim()
      upgradePrompt = `Exported ${exportedCount} of ${totalCount} ${unitLabel} on the ${planLabel} plan. Upgrade to Pro to export the remaining ${remainingCount} ${unitLabel}${urlSuffix}.`
    }
  }

  return {
    items: exportedItems,
    totalCount,
    exportedCount,
    truncated,
    remainingCount,
    cap,
    tier: normalizedTier || 'free',
    ...(options.upgradeUrl?.trim() ? { upgradeUrl: options.upgradeUrl.trim() } : {}),
    upgradePrompt,
  }
}
