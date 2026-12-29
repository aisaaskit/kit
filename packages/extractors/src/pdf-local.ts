/**
 * Pure, runtime-agnostic PDF/OCR line reconstruction & integer-cent financial
 * statement reconciliation primitives.
 *
 * Zero dependency on `pdfjs-dist` or Node-only APIs: callers in browser, Node,
 * or Cloudflare Workers feed text items from `pdfjs-dist` (`{ str, transform }`)
 * or any OCR engine (`{ text, x, y, page? }`).
 */

export type StatementCurrency = 'USD' | 'GBP' | 'EUR' | 'CAD' | 'AUD' | 'ZAR' | 'INR'

export interface PositionedTextItem {
  /** Text content (OCR boxes typically provide `text`; pdfjs-dist provides `str`). */
  text?: string
  str?: string
  /** Horizontal coordinate (used directly when provided; falls back to `transform[4]`). */
  x?: number
  /** Vertical coordinate (used directly when provided; falls back to `transform[5]`). */
  y?: number
  /** Optional 6-element PDF affine transform `[a, b, c, d, x, y]` from `pdfjs-dist`. */
  transform?: readonly number[]
  /** Optional 1-based page number to keep multi-page documents ordered per page. */
  page?: number
  width?: number
  height?: number
}

export interface GroupTextItemsOptions {
  /** Maximum vertical distance (in coordinate units/px) for items on the same line (default: 3). */
  yTolerance?: number
  /**
   * Coordinate axis order for reading lines top-to-bottom:
   * - `'bottom-up'` (default): higher Y appears first (PDF / `pdfjs-dist` standard).
   * - `'top-down'`: smaller Y appears first (DOM / image OCR bounding boxes).
   */
  yDirection?: 'bottom-up' | 'top-down'
  /** Delimiter inserted between horizontal items on the same line (default: `'  '`). */
  columnSeparator?: string
}

export interface ReconstructedLine {
  page: number
  y: number
  text: string
  items: Array<{ x: number; y: number; text: string }>
}

export interface StatementTransaction {
  id: string
  date: string
  description: string
  debit: number
  credit: number
  amount: number
  balance: number | null
  category: string
  reference?: string
}

export type TransactionOrder = 'auto' | 'asc' | 'desc'

export interface ExtractTransactionsOptions {
  fallbackYear?: number
  bankHint?: string
  pageCount?: number
  currency?: StatementCurrency
  openingBalance?: number | null
  closingBalance?: number | null
  /** Chronological order of input rows (`'auto'` detects ascending vs newest-first statements). */
  order?: TransactionOrder
}

export interface ExtractedStatement {
  bankName: string
  bankId: string
  accountMask: string
  currency: StatementCurrency
  statementPeriod: string
  openingBalance: number | null
  closingBalance: number | null
  pageCount: number
  extractedLineCount: number
  isLikelyScanned: boolean
  transactions: StatementTransaction[]
}

export interface ReconcilableTransaction {
  id: string
  date?: string
  debit?: number
  credit?: number
  amount?: number
  balance?: number | null
}

export interface BalanceReconciliationResult {
  status: 'reconciled' | 'mismatch' | 'incomplete'
  openingBalance: number | null
  closingBalance: number | null
  expectedClosing: number | null
  totalCredits: number
  totalDebits: number
  netChange: number
  delta: number
  deltaCents: number
  anomalousRowIds: string[]
  message: string
}

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  sept: '09',
  oct: '10',
  nov: '11',
  dec: '12',
}

const CREDIT_HINT_RE =
  /\b(deposit|credit|payout|settlement|refund|wire in|interest|direct dep|faster payment in|receipt|client payment|stripe transfer|shopify payout)\b/i

const DATE_START_RE =
  /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}(?:[-/]\d{2,4})?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*(?:\s+\d{2,4})?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{2,4})?)\b/i

const BALANCE_SUMMARY_LINE_RE =
  /(?:beginning|opening|ending|closing|previous|starting)\s+balance|balance\s+(?:brought|carried)\s+forward/i

const MONEY_NUMBER_SRC =
  '(?:(?:\\d{1,3}(?:,\\d{3})+|\\d+)\\.\\d{2}|(?:\\d{1,3}(?:\\.\\d{3})+|\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+|\\d+),\\d{2})(?![\\d]|[.,]\\d)'
const MONEY_TOKEN_RE = new RegExp(
  `(?:[-−+][ \\u00a0]?[$£€₹]|[$£€₹][ \\u00a0]?[-−+]?)[ \\u00a0]?${MONEY_NUMBER_SRC}(?:[ \\u00a0]?(?:CR|DR)\\b|[-−](?![ \\u00a0]*\\d))?` +
    `|(?:[-−+][ \\u00a0]?|(?<![\\d.,]))${MONEY_NUMBER_SRC}(?:[ \\u00a0]?[$£€₹](?![ \\u00a0+\\-−]*\\d))?(?:[ \\u00a0]?(?:CR|DR)\\b|[-−](?![ \\u00a0]*\\d))?` +
    `|\\(\\s*[$£€₹]?\\s*${MONEY_NUMBER_SRC}(?:\\s*[$£€₹])?\\s*\\)`,
  'gi',
)

/**
 * Converts a decimal currency amount into exact integer cents using IEEE-754 half-up rounding.
 */
export function toCents(value: number): number {
  if (!Number.isFinite(value)) return 0
  const cents = Math.sign(value) * Math.round(Math.abs(value) * 100 + 1e-9)
  return cents === 0 ? 0 : cents
}

/**
 * Converts integer cents back to a two-decimal currency number.
 */
export function fromCents(cents: number): number {
  if (!Number.isFinite(cents)) return 0
  const value = Math.round(cents) / 100
  return value === 0 ? 0 : value
}

export function formatMoney(value: number | null, currency: string = 'USD'): string {
  if (value === null || !Number.isFinite(value)) return '—'
  const symbol =
    currency === 'GBP'
      ? '£'
      : currency === 'EUR'
        ? '€'
        : currency === 'INR'
          ? '₹'
          : currency === 'ZAR'
            ? 'R'
            : '$'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return `${sign}${symbol}${abs}`
}

export function normalizeStatementDate(
  raw: string,
  fallbackYear = new Date().getUTCFullYear(),
): string {
  const s = raw.trim()
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s)
  if (iso) {
    return `${iso[1]}-${iso[2]!.padStart(2, '0')}-${iso[3]!.padStart(2, '0')}`
  }

  const slashFull = /^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/.exec(s)
  if (slashFull) {
    const a = Number(slashFull[1])
    const b = Number(slashFull[2])
    let yr = Number(slashFull[3])
    if (yr < 100) yr += 2000
    let month = a
    let day = b
    if (a > 12 && b <= 12) {
      day = a
      month = b
    }
    return `${yr}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  }

  const slashShort = /^(\d{1,2})\/(\d{1,2})$/.exec(s)
  if (slashShort) {
    return `${fallbackYear}-${slashShort[1]!.padStart(2, '0')}-${slashShort[2]!.padStart(2, '0')}`
  }

  const dMon = /^(\d{1,2})\s+([A-Za-z]{3,4})(?:[,\s]+(\d{2,4}))?$/.exec(s)
  if (dMon) {
    const m = MONTH_MAP[dMon[2]!.toLowerCase()]
    if (m) {
      let yr = dMon[3] ? Number(dMon[3]) : fallbackYear
      if (yr < 100) yr += 2000
      return `${yr}-${m}-${dMon[1]!.padStart(2, '0')}`
    }
  }

  const monD = /^([A-Za-z]{3,4})\s+(\d{1,2})(?:[,\s]+(\d{2,4}))?$/.exec(s)
  if (monD) {
    const m = MONTH_MAP[monD[1]!.toLowerCase()]
    if (m) {
      let yr = monD[3] ? Number(monD[3]) : fallbackYear
      if (yr < 100) yr += 2000
      return `${yr}-${m}-${monD[2]!.padStart(2, '0')}`
    }
  }

  return s
}

export function parseMoneyToken(token: string): { value: number; explicitSign: boolean } | null {
  const cleaned = token.trim()
  if (!cleaned) return null
  const isParenNeg = cleaned.startsWith('(') && cleaned.endsWith(')')
  const isTrailingNeg = cleaned.endsWith('-') || cleaned.endsWith('−') || /\bDR$/i.test(cleaned)
  const isLeadingNeg = /^[$£€₹]?\s*[-−]/.test(cleaned)
  const isExplicitPos = /^[$£€₹]?\s*\+/.test(cleaned) || /\bCR$/i.test(cleaned)

  let body = cleaned
  if (isParenNeg) body = body.slice(1, -1).trim()
  body = body
    .replace(/^[$£€₹]\s*/, '')
    .replace(/^[+\-−]\s*/, '')
    .replace(/^[$£€₹]\s*/, '')
    .replace(/\s*(?:CR|DR)$/i, '')
    .replace(/\s*[-−]$/, '')
    .replace(/\s*[$£€₹]$/, '')
    .trim()

  let numericStr: string | null = null
  // European decimal format (e.g. 12,50 | 1.234,56 | 1 234,56 | 1.234.567,89)
  if (/^(?:\d{1,3}(?:\.\d{3})+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+),\d{2}$/.test(body)) {
    numericStr = body.replace(/[. \u00a0\u202f]/g, '').replace(',', '.')
  }
  // Standard dot-decimal / US thousands format (e.g. 1,234.56 | 1 234.56 | 1234.56 | 1,234 | 1234)
  else if (
    /^(?:\d{1,3}(?:,\d{3})+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:\.\d{1,2})?$/.test(body)
  ) {
    numericStr = body.replace(/[, \u00a0\u202f]/g, '')
  }

  if (!numericStr) return null
  const num = Number.parseFloat(numericStr)
  if (!Number.isFinite(num)) return null
  const isNeg = isParenNeg || isTrailingNeg || isLeadingNeg
  const value = isNeg ? -Math.abs(num) : Math.abs(num)
  return {
    value: value === 0 ? 0 : value,
    explicitSign: isNeg || isExplicitPos,
  }
}

export function classifyTransactionCategory(description: string, amount: number): string {
  const d = description.toLowerCase()
  if (amount > 0) {
    if (/stripe|paypal|shopify|square|payout|settlement|invoice|client|wire in|deposit/.test(d)) {
      return 'Revenue / Deposits'
    }
    if (/refund|reversal|cashback/.test(d)) return 'Refunds'
    if (/interest/.test(d)) return 'Interest Income'
    return 'Credits / Other Income'
  }
  if (/payroll|gusto|adp|rippling|salary|wages/.test(d)) return 'Payroll'
  if (
    /aws|cloudflare|google cloud|github|openai|slack|figma|notion|vercel|adobe|microsoft|zoom|saas/.test(
      d,
    )
  ) {
    return 'Software & Cloud'
  }
  if (
    /uber|lyft|delta|united|british airways|hotel|airbnb|airline|coffee|cafe|restaurant|doordash/.test(
      d,
    )
  ) {
    return 'Travel & Meals'
  }
  if (
    /rent|wework|regus|electric|water|verizon|at&t|comcast|bt group|vodafone|utility/.test(d)
  ) {
    return 'Office & Utilities'
  }
  if (/fee|service charge|overdraft|wire fee|monthly maintenance/.test(d)) return 'Bank Fees'
  if (/irs|hmrc|tax|vat/.test(d)) return 'Taxes'
  if (/transfer|ach|zelle|faster payment|card payment/.test(d)) return 'Transfers'
  return 'Operating Expense'
}

function resolveGroupOptions(
  yToleranceOrOptions?: number | GroupTextItemsOptions,
): Required<GroupTextItemsOptions> {
  if (typeof yToleranceOrOptions === 'number') {
    return {
      yTolerance: Math.max(0, yToleranceOrOptions),
      yDirection: 'bottom-up',
      columnSeparator: '  ',
    }
  }
  return {
    yTolerance: Math.max(0, yToleranceOrOptions?.yTolerance ?? 3),
    yDirection: yToleranceOrOptions?.yDirection ?? 'bottom-up',
    columnSeparator: yToleranceOrOptions?.columnSeparator ?? '  ',
  }
}

/**
 * Reconstructs coordinate-sorted visual lines with full geometry metadata
 * from `pdfjs-dist` text items or OCR bounding boxes.
 */
export function groupTextItemsIntoStructuredLines(
  items: readonly PositionedTextItem[],
  yToleranceOrOptions?: number | GroupTextItemsOptions,
): ReconstructedLine[] {
  const opts = resolveGroupOptions(yToleranceOrOptions)
  const byPage = new Map<number, Array<{ x: number; y: number; text: string }>>()

  for (const raw of items) {
    const text = (raw.text ?? raw.str ?? '').trim()
    if (!text) continue
    const x =
      typeof raw.x === 'number' && Number.isFinite(raw.x)
        ? raw.x
        : raw.transform && raw.transform.length >= 6 && Number.isFinite(raw.transform[4])
          ? raw.transform[4]!
          : null
    const y =
      typeof raw.y === 'number' && Number.isFinite(raw.y)
        ? raw.y
        : raw.transform && raw.transform.length >= 6 && Number.isFinite(raw.transform[5])
          ? raw.transform[5]!
          : null
    if (x === null || y === null) continue
    const page = typeof raw.page === 'number' && Number.isFinite(raw.page) ? raw.page : 1
    const list = byPage.get(page) ?? []
    list.push({ x, y, text })
    byPage.set(page, list)
  }

  const pages = [...byPage.keys()].sort((a, b) => a - b)
  const output: ReconstructedLine[] = []

  for (const page of pages) {
    const pageItems = byPage.get(page)!
    pageItems.sort((a, b) => {
      const yDiff = opts.yDirection === 'bottom-up' ? b.y - a.y : a.y - b.y
      if (yDiff !== 0) return yDiff
      return a.x - b.x
    })

    const clusters: Array<{ anchorY: number; items: Array<{ x: number; y: number; text: string }> }> =
      []

    for (const item of pageItems) {
      let matchedCluster: (typeof clusters)[number] | undefined
      for (let i = clusters.length - 1; i >= 0; i -= 1) {
        if (Math.abs(item.y - clusters[i]!.anchorY) <= opts.yTolerance) {
          matchedCluster = clusters[i]
          break
        }
        // Items are sorted by Y, so once past tolerance we can stop scanning older clusters.
        const delta =
          opts.yDirection === 'bottom-up'
            ? clusters[i]!.anchorY - item.y
            : item.y - clusters[i]!.anchorY
        if (delta > opts.yTolerance) break
      }

      if (matchedCluster) {
        matchedCluster.items.push(item)
      } else {
        clusters.push({ anchorY: item.y, items: [item] })
      }
    }

    for (const cluster of clusters) {
      cluster.items.sort((a, b) => a.x - b.x)
      const joined = cluster.items
        .map((i) => i.text)
        .join(opts.columnSeparator)
        .replace(/\s{3,}/g, opts.columnSeparator)
        .trim()
      if (joined) {
        output.push({
          page,
          y: cluster.anchorY,
          text: joined,
          items: cluster.items,
        })
      }
    }
  }

  return output
}

/**
 * Groups positioned PDF/OCR text items into ordered text lines using Y-coordinate tolerance.
 */
export function groupTextItemsIntoLines(
  items: readonly PositionedTextItem[],
  yToleranceOrOptions: number | GroupTextItemsOptions = 3,
): string[] {
  return groupTextItemsIntoStructuredLines(items, yToleranceOrOptions).map((l) => l.text)
}

function detectCurrency(text: string): StatementCurrency {
  if (/£|\bGBP\b|barclays|lloyds|hsbc uk|natwest|monzo/i.test(text)) return 'GBP'
  if (/€|\bEUR\b/i.test(text)) return 'EUR'
  if (/\bZAR\b|fnb|absa|nedbank|standard bank/i.test(text)) return 'ZAR'
  if (/₹|\bINR\b|\bSBI\b|hdfc|icici/i.test(text)) return 'INR'
  if (/\bCAD\b|rbc|td canada/i.test(text)) return 'CAD'
  if (/\bAUD\b|commbank|westpac/i.test(text)) return 'AUD'
  return 'USD'
}

function detectBankMeta(text: string, hint?: string): { bankName: string; bankId: string } {
  const combined = `${hint ?? ''} ${text}`
  if (/chase|jpmorgan/i.test(combined)) {
    return { bankName: 'Chase Business Checking', bankId: 'chase' }
  }
  if (/barclays/i.test(combined)) {
    return { bankName: 'Barclays UK Business', bankId: 'barclays' }
  }
  if (/bank of america|bofa/i.test(combined)) {
    return { bankName: 'Bank of America Business', bankId: 'bofa' }
  }
  if (/wells fargo/i.test(combined)) {
    return { bankName: 'Wells Fargo Business', bankId: 'wellsfargo' }
  }
  if (/hsbc/i.test(combined)) return { bankName: 'HSBC Commercial', bankId: 'hsbc' }
  if (/mercury/i.test(combined)) return { bankName: 'Mercury Checking', bankId: 'mercury' }
  if (/sbi|state bank of india/i.test(combined)) {
    return { bankName: 'State Bank of India', bankId: 'sbi' }
  }
  return { bankName: 'Detected Bank Statement', bankId: 'generic' }
}

function isIsoDateString(value: string | undefined): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
}

function detectChronologicalOrder(
  rows: ReadonlyArray<{
    date?: string
    amountCents?: number
    absAmountCents?: number
    balanceCents: number | null
  }>,
  openingBalanceCents: number | null,
  closingBalanceCents: number | null,
  explicitOrder: TransactionOrder = 'auto',
): 'asc' | 'desc' {
  if (explicitOrder === 'asc' || explicitOrder === 'desc') return explicitOrder
  if (rows.length < 2) return 'asc'

  let ascBalScore = 0
  let descBalScore = 0

  for (let i = 1; i < rows.length; i += 1) {
    const prev = rows[i - 1]!
    const curr = rows[i]!
    if (prev.balanceCents === null || curr.balanceCents === null) continue

    if (curr.amountCents !== undefined && prev.amountCents !== undefined) {
      if (prev.balanceCents + curr.amountCents === curr.balanceCents) ascBalScore += 2
      if (curr.balanceCents + prev.amountCents === prev.balanceCents) descBalScore += 2
    } else {
      const diff = Math.abs(curr.balanceCents - prev.balanceCents)
      if (curr.absAmountCents !== undefined && diff === curr.absAmountCents) ascBalScore += 1
      if (prev.absAmountCents !== undefined && diff === prev.absAmountCents) descBalScore += 1
    }
  }

  const first = rows[0]!
  const last = rows[rows.length - 1]!
  if (openingBalanceCents !== null) {
    if (first.balanceCents !== null) {
      if (first.amountCents !== undefined) {
        if (openingBalanceCents + first.amountCents === first.balanceCents) ascBalScore += 2
      } else if (
        first.absAmountCents !== undefined &&
        Math.abs(first.balanceCents - openingBalanceCents) === first.absAmountCents
      ) {
        ascBalScore += 1
      }
    }
    if (last.balanceCents !== null) {
      if (last.amountCents !== undefined) {
        if (openingBalanceCents + last.amountCents === last.balanceCents) descBalScore += 2
      } else if (
        last.absAmountCents !== undefined &&
        Math.abs(last.balanceCents - openingBalanceCents) === last.absAmountCents
      ) {
        descBalScore += 1
      }
    }
  }
  if (closingBalanceCents !== null) {
    if (last.balanceCents !== null && last.balanceCents === closingBalanceCents) ascBalScore += 1
    if (first.balanceCents !== null && first.balanceCents === closingBalanceCents) descBalScore += 1
  }

  if (descBalScore > ascBalScore) return 'desc'
  if (ascBalScore > descBalScore) return 'asc'

  let ascDateSteps = 0
  let descDateSteps = 0
  let prevDate: string | null = null
  for (const row of rows) {
    if (!isIsoDateString(row.date)) continue
    if (prevDate !== null) {
      if (row.date > prevDate) ascDateSteps += 1
      else if (row.date < prevDate) descDateSteps += 1
    }
    prevDate = row.date
  }

  if (descDateSteps > 0 && ascDateSteps === 0) return 'desc'
  if (ascDateSteps > 0 && descDateSteps === 0) return 'asc'
  if (descDateSteps > ascDateSteps) return 'desc'
  return 'asc'
}

function tryParseCsvLines(
  lines: readonly string[],
  opts: ExtractTransactionsOptions,
): ExtractedStatement | null {
  if (lines.length < 2) return null
  const header = lines[0]!.toLowerCase()
  if (!header.includes(',') || !header.includes('date')) return null

  const splitCsvLine = (line: string): string[] => {
    const out: string[] = []
    let cur = ''
    let inQuotes = false
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"'
          i += 1
        } else {
          inQuotes = !inQuotes
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim())
        cur = ''
      } else {
        cur += ch
      }
    }
    out.push(cur.trim())
    return out
  }

  const rawHeaderCells = splitCsvLine(lines[0]!)
  const tokenizedCols = rawHeaderCells.map((c) =>
    c
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
  )

  const hasWord = (tokens: readonly string[], ...words: string[]): boolean =>
    words.some((w) => tokens.includes(w))
  const hasPhrase = (tokens: readonly string[], first: string, second: string): boolean => {
    for (let i = 0; i + 1 < tokens.length; i += 1) {
      if (tokens[i] === first && tokens[i + 1] === second) return true
    }
    return false
  }

  const usedCols = new Set<number>()
  const pickColumn = (predicate: (tokens: readonly string[]) => boolean): number => {
    for (let idx = 0; idx < tokenizedCols.length; idx += 1) {
      if (usedCols.has(idx)) continue
      if (predicate(tokenizedCols[idx]!)) {
        usedCols.add(idx)
        return idx
      }
    }
    return -1
  }

  const dateIdx = pickColumn((t) =>
    t.some((w) => w === 'date' || w === 'datetime' || w === 'posted' || w.endsWith('date')),
  )
  const balIdx = pickColumn((t) =>
    t.some((w) => w === 'balance' || w === 'bal' || w.endsWith('balance')),
  )
  const descIdx = pickColumn(
    (t) =>
      hasWord(
        t,
        'description',
        'desc',
        'payee',
        'memo',
        'narration',
        'details',
        'particulars',
        'merchant',
      ) || t.some((w) => w.startsWith('desc')),
  )
  const debitIdx = pickColumn(
    (t) =>
      hasWord(t, 'debit', 'debits', 'withdrawal', 'withdrawals', 'outflow', 'outflows', 'dr') ||
      (t.length === 1 && t[0] === 'out') ||
      hasPhrase(t, 'paid', 'out') ||
      hasPhrase(t, 'money', 'out') ||
      hasPhrase(t, 'cash', 'out') ||
      hasPhrase(t, 'funds', 'out') ||
      hasPhrase(t, 'amount', 'out') ||
      hasPhrase(t, 'transfer', 'out'),
  )
  const creditIdx = pickColumn(
    (t) =>
      hasWord(t, 'credit', 'credits', 'deposit', 'deposits', 'inflow', 'inflows', 'cr') ||
      (t.length === 1 && t[0] === 'in') ||
      hasPhrase(t, 'paid', 'in') ||
      hasPhrase(t, 'money', 'in') ||
      hasPhrase(t, 'cash', 'in') ||
      hasPhrase(t, 'funds', 'in') ||
      hasPhrase(t, 'amount', 'in') ||
      hasPhrase(t, 'transfer', 'in'),
  )
  const amountIdx = pickColumn(
    (t) =>
      (t.length === 1 && (t[0] === 'amount' || t[0] === 'amt')) ||
      hasPhrase(t, 'transaction', 'amount') ||
      hasPhrase(t, 'net', 'amount'),
  )

  if (dateIdx < 0 || (amountIdx < 0 && debitIdx < 0 && creditIdx < 0)) return null

  const fallbackDescIdx =
    descIdx >= 0
      ? descIdx
      : tokenizedCols.findIndex((_, idx) => !usedCols.has(idx))

  const fallbackYear = opts.fallbackYear ?? new Date().getUTCFullYear()
  const transactions: StatementTransaction[] = []
  for (let i = 1; i < lines.length; i += 1) {
    const cells = splitCsvLine(lines[i]!)
    if (cells.length < 2) continue
    const rawDate = cells[dateIdx] ?? ''
    if (!rawDate) continue
    const description =
      (fallbackDescIdx >= 0 ? cells[fallbackDescIdx] : '') || 'Statement Transaction'

    let debit = 0
    let credit = 0
    if (amountIdx >= 0 && cells[amountIdx]) {
      const parsed = parseMoneyToken(cells[amountIdx]!)
      if (parsed) {
        if (parsed.value < 0) debit = Math.abs(parsed.value)
        else credit = Math.abs(parsed.value)
      }
    } else {
      const d = debitIdx >= 0 ? parseMoneyToken(cells[debitIdx] ?? '') : null
      const c = creditIdx >= 0 ? parseMoneyToken(cells[creditIdx] ?? '') : null
      debit = d ? Math.abs(d.value) : 0
      credit = c ? Math.abs(c.value) : 0
    }
    const balParsed = balIdx >= 0 && cells[balIdx] ? parseMoneyToken(cells[balIdx]!) : null
    const amount = fromCents(toCents(credit) - toCents(debit))
    transactions.push({
      id: `tx-${transactions.length + 1}`,
      date: normalizeStatementDate(rawDate, fallbackYear),
      description,
      debit,
      credit,
      amount,
      balance: balParsed ? balParsed.value : null,
      category: classifyTransactionCategory(description, amount),
    })
  }

  if (transactions.length === 0) return null
  const joined = lines.join('\n')
  const bank = detectBankMeta(joined, opts.bankHint)
  const order = detectChronologicalOrder(
    transactions.map((t) => ({
      date: t.date,
      amountCents: toCents(t.amount),
      balanceCents: t.balance !== null ? toCents(t.balance) : null,
    })),
    opts.openingBalance !== undefined && opts.openingBalance !== null
      ? toCents(opts.openingBalance)
      : null,
    opts.closingBalance !== undefined && opts.closingBalance !== null
      ? toCents(opts.closingBalance)
      : null,
    opts.order,
  )
  const oldest = order === 'desc' ? transactions[transactions.length - 1]! : transactions[0]!
  const newest = order === 'desc' ? transactions[0]! : transactions[transactions.length - 1]!
  const inferredOpening =
    oldest.balance !== null ? fromCents(toCents(oldest.balance) - toCents(oldest.amount)) : null
  const inferredClosing = newest.balance

  return {
    bankName: bank.bankName,
    bankId: bank.bankId,
    accountMask: '•••• 0000',
    currency: opts.currency ?? detectCurrency(joined),
    statementPeriod: `${oldest.date} to ${newest.date}`,
    openingBalance: opts.openingBalance !== undefined ? opts.openingBalance : inferredOpening,
    closingBalance: opts.closingBalance !== undefined ? opts.closingBalance : inferredClosing,
    pageCount: Math.max(1, opts.pageCount ?? 1),
    extractedLineCount: lines.length,
    isLikelyScanned: false,
    transactions,
  }
}

/**
 * Extracts structured financial statement metadata and transaction rows from ordered text lines.
 */
export function extractTransactionsFromLines(
  rawLines: readonly string[],
  opts: ExtractTransactionsOptions = {},
): ExtractedStatement {
  const lines = rawLines.map((l) => l.trim()).filter((l) => l.length > 0)
  const pageCount = Math.max(1, opts.pageCount ?? 1)

  const csvAttempt = tryParseCsvLines(lines, opts)
  if (csvAttempt) {
    return csvAttempt
  }

  const rawText = lines.join('\n')
  const currency = opts.currency ?? detectCurrency(rawText)
  const bank = detectBankMeta(rawText, opts.bankHint)

  let openingBalance: number | null =
    opts.openingBalance !== undefined ? opts.openingBalance : null
  let closingBalance: number | null =
    opts.closingBalance !== undefined ? opts.closingBalance : null

  const yearMatch = /\b(20\d{2})\b/.exec(rawText)
  const fallbackYear =
    opts.fallbackYear ?? (yearMatch ? Number(yearMatch[1]) : new Date().getUTCFullYear())

  const maskMatch = /(?:account(?:\s+number)?[:#\s]*[*•xX\s-]*(\d{4}))/i.exec(rawText)
  const accountMask = maskMatch ? `•••• ${maskMatch[1]}` : '•••• 0000'

  for (const line of lines) {
    if (
      openingBalance === null &&
      /(?:beginning|opening|previous|starting)\s+balance|balance\s+brought\s+forward/i.test(line)
    ) {
      const tokens = line.match(MONEY_TOKEN_RE)
      if (tokens && tokens.length > 0) {
        const parsed = parseMoneyToken(tokens[tokens.length - 1]!)
        if (parsed) openingBalance = parsed.value
      }
    }
    if (
      closingBalance === null &&
      /(?:ending|closing|new|current)\s+balance|balance\s+carried\s+forward/i.test(line)
    ) {
      const tokens = line.match(MONEY_TOKEN_RE)
      if (tokens && tokens.length > 0) {
        const parsed = parseMoneyToken(tokens[tokens.length - 1]!)
        if (parsed) closingBalance = parsed.value
      }
    }
  }

  interface RawStatementRow {
    date: string
    description: string
    parsedTokens: Array<{ value: number; explicitSign: boolean }>
  }

  const rawRows: RawStatementRow[] = []

  for (const line of lines) {
    if (
      /^(?:beginning|opening|ending|closing|total|subtotal|page\s+\d)/i.test(line) ||
      BALANCE_SUMMARY_LINE_RE.test(line)
    ) {
      continue
    }
    const dateMatch = DATE_START_RE.exec(line)
    if (!dateMatch) continue

    const rawDate = dateMatch[1]!
    const rest = line.slice(dateMatch[0].length).trim()
    const moneyMatches = [...rest.matchAll(MONEY_TOKEN_RE)]
    if (moneyMatches.length === 0) continue

    const firstMoneyIndex = moneyMatches[0]!.index ?? rest.length
    const description =
      rest
        .slice(0, firstMoneyIndex)
        .replace(/\s{2,}/g, ' ')
        .replace(/[-|]+$/, '')
        .trim() || 'Bank Transaction'

    const parsedTokens = moneyMatches
      .map((m) => parseMoneyToken(m[0]))
      .filter((t): t is { value: number; explicitSign: boolean } => t !== null)

    if (parsedTokens.length === 0) continue

    rawRows.push({
      date: normalizeStatementDate(rawDate, fallbackYear),
      description,
      parsedTokens,
    })
  }

  const order = detectChronologicalOrder(
    rawRows.map((row) => {
      if (row.parsedTokens.length >= 3) {
        const d = Math.abs(row.parsedTokens[row.parsedTokens.length - 3]!.value)
        const c = Math.abs(row.parsedTokens[row.parsedTokens.length - 2]!.value)
        const b = row.parsedTokens[row.parsedTokens.length - 1]!.value
        return {
          date: row.date,
          amountCents: toCents(c) - toCents(d),
          balanceCents: toCents(b),
        }
      }
      if (row.parsedTokens.length === 2) {
        const amtTok = row.parsedTokens[0]!
        const balTok = row.parsedTokens[1]!
        return {
          date: row.date,
          ...(amtTok.explicitSign
            ? { amountCents: toCents(amtTok.value) }
            : { absAmountCents: toCents(Math.abs(amtTok.value)) }),
          balanceCents: toCents(balTok.value),
        }
      }
      const amtTok = row.parsedTokens[0]!
      return {
        date: row.date,
        ...(amtTok.explicitSign
          ? { amountCents: toCents(amtTok.value) }
          : { absAmountCents: toCents(Math.abs(amtTok.value)) }),
        balanceCents: null,
      }
    }),
    openingBalance !== null ? toCents(openingBalance) : null,
    closingBalance !== null ? toCents(closingBalance) : null,
    opts.order,
  )

  const transactions: StatementTransaction[] = new Array(rawRows.length)
  let prevBalanceCents: number | null = openingBalance !== null ? toCents(openingBalance) : null
  const iterationIndices =
    order === 'desc'
      ? Array.from({ length: rawRows.length }, (_, k) => rawRows.length - 1 - k)
      : Array.from({ length: rawRows.length }, (_, k) => k)

  for (const idx of iterationIndices) {
    const row = rawRows[idx]!
    const { parsedTokens, description, date } = row

    let debit = 0
    let credit = 0
    let balance: number | null = null

    if (parsedTokens.length >= 3) {
      const d = parsedTokens[parsedTokens.length - 3]!
      const c = parsedTokens[parsedTokens.length - 2]!
      const b = parsedTokens[parsedTokens.length - 1]!
      debit = Math.abs(d.value)
      credit = Math.abs(c.value)
      balance = b.value
    } else if (parsedTokens.length === 2) {
      const amtTok = parsedTokens[0]!
      const balTok = parsedTokens[1]!
      balance = balTok.value

      let signedAmt = amtTok.value
      if (!amtTok.explicitSign) {
        if (prevBalanceCents !== null) {
          const balCents = toCents(balance)
          const absCents = toCents(Math.abs(amtTok.value))
          if (prevBalanceCents + absCents === balCents) {
            signedAmt = Math.abs(amtTok.value)
          } else if (prevBalanceCents - absCents === balCents) {
            signedAmt = -Math.abs(amtTok.value)
          } else {
            signedAmt = CREDIT_HINT_RE.test(description)
              ? Math.abs(amtTok.value)
              : -Math.abs(amtTok.value)
          }
        } else {
          signedAmt = CREDIT_HINT_RE.test(description)
            ? Math.abs(amtTok.value)
            : -Math.abs(amtTok.value)
        }
      }
      if (signedAmt < 0) debit = Math.abs(signedAmt)
      else credit = Math.abs(signedAmt)
    } else {
      const amtTok = parsedTokens[0]!
      let signedAmt = amtTok.value
      if (!amtTok.explicitSign) {
        signedAmt = CREDIT_HINT_RE.test(description)
          ? Math.abs(amtTok.value)
          : -Math.abs(amtTok.value)
      }
      if (signedAmt < 0) debit = Math.abs(signedAmt)
      else credit = Math.abs(signedAmt)
    }

    const amount = fromCents(toCents(credit) - toCents(debit))
    if (balance !== null) {
      prevBalanceCents = toCents(balance)
    } else if (prevBalanceCents !== null) {
      prevBalanceCents = prevBalanceCents + toCents(amount)
    }

    transactions[idx] = {
      id: `tx-${idx + 1}`,
      date,
      description,
      debit,
      credit,
      amount,
      balance,
      category: classifyTransactionCategory(description, amount),
    }
  }

  const oldestTx =
    transactions.length > 0
      ? order === 'desc'
        ? transactions[transactions.length - 1]!
        : transactions[0]!
      : null
  const newestTx =
    transactions.length > 0
      ? order === 'desc'
        ? transactions[0]!
        : transactions[transactions.length - 1]!
      : null

  if (openingBalance === null && oldestTx && oldestTx.balance !== null) {
    openingBalance = fromCents(toCents(oldestTx.balance) - toCents(oldestTx.amount))
  }
  if (closingBalance === null && newestTx && newestTx.balance !== null) {
    closingBalance = newestTx.balance
  }

  const period =
    oldestTx && newestTx ? `${oldestTx.date} to ${newestTx.date}` : 'Current Statement Period'

  const isLikelyScanned = lines.length < 4 && transactions.length === 0

  return {
    bankName: bank.bankName,
    bankId: bank.bankId,
    accountMask,
    currency,
    statementPeriod: period,
    openingBalance,
    closingBalance,
    pageCount,
    extractedLineCount: lines.length,
    isLikelyScanned,
    transactions,
  }
}

/**
 * Convenience helper to parse a multi-line raw statement text block into an `ExtractedStatement`.
 */
export function parseStatementText(
  rawText: string,
  opts: ExtractTransactionsOptions = {},
): ExtractedStatement {
  const lines = String(rawText ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
  return extractTransactionsFromLines(lines, opts)
}

function getRowCreditDebitCents(row: ReconcilableTransaction): {
  creditCents: number
  debitCents: number
} {
  if (row.credit !== undefined || row.debit !== undefined) {
    return {
      creditCents: toCents(Math.abs(row.credit ?? 0)),
      debitCents: toCents(Math.abs(row.debit ?? 0)),
    }
  }
  const amtCents = toCents(row.amount ?? 0)
  return amtCents >= 0
    ? { creditCents: amtCents, debitCents: 0 }
    : { creditCents: 0, debitCents: Math.abs(amtCents) }
}

/**
 * Deterministic integer-cent financial balance reconciliation with 3-pass anomaly localization:
 * 1. Row-by-row running balance continuity check (automatically ordered oldest -> newest).
 * 2. Exact discrepancy (`|amount| === |delta|`) or sign-flip (`2 * |amount| === |delta|`) matching.
 * 3. Fallback cue on the chronological trailing row if discrepancy remains unlocalized.
 */
export function reconcileBalance(
  transactions: readonly ReconcilableTransaction[],
  openingBalance: number | null | undefined,
  closingBalance: number | null | undefined,
  opts: { currency?: string; order?: TransactionOrder } = {},
): BalanceReconciliationResult {
  const currency = opts.currency ?? 'USD'
  let totalCreditsCents = 0
  let totalDebitsCents = 0

  for (const row of transactions) {
    const { creditCents, debitCents } = getRowCreditDebitCents(row)
    totalCreditsCents += creditCents
    totalDebitsCents += debitCents
  }

  const netChangeCents = totalCreditsCents - totalDebitsCents
  const totalCredits = fromCents(totalCreditsCents)
  const totalDebits = fromCents(totalDebitsCents)
  const netChange = fromCents(netChangeCents)

  const normalizedOpening =
    openingBalance !== null && openingBalance !== undefined && Number.isFinite(openingBalance)
      ? openingBalance
      : null
  const normalizedClosing =
    closingBalance !== null && closingBalance !== undefined && Number.isFinite(closingBalance)
      ? closingBalance
      : null

  if (normalizedOpening === null || normalizedClosing === null) {
    return {
      status: 'incomplete',
      openingBalance: normalizedOpening,
      closingBalance: normalizedClosing,
      expectedClosing:
        normalizedOpening !== null
          ? fromCents(toCents(normalizedOpening) + netChangeCents)
          : null,
      totalCredits,
      totalDebits,
      netChange,
      delta: 0,
      deltaCents: 0,
      anomalousRowIds: [],
      message:
        'Provide both Opening and Closing balances to run deterministic Balance Proof verification.',
    }
  }

  const openingCents = toCents(normalizedOpening)
  const closingCents = toCents(normalizedClosing)
  const expectedClosingCents = openingCents + netChangeCents
  const deltaCents = expectedClosingCents - closingCents

  if (deltaCents === 0) {
    return {
      status: 'reconciled',
      openingBalance: fromCents(openingCents),
      closingBalance: fromCents(closingCents),
      expectedClosing: fromCents(expectedClosingCents),
      totalCredits,
      totalDebits,
      netChange,
      delta: 0,
      deltaCents: 0,
      anomalousRowIds: [],
      message: 'Opening Balance + Sum(Transactions) matches Closing Balance to the exact cent.',
    }
  }

  // Pass 1: running balance continuity check in chronological (oldest -> newest) order
  const order = detectChronologicalOrder(
    transactions.map((row) => {
      const { creditCents, debitCents } = getRowCreditDebitCents(row)
      return {
        date: row.date,
        amountCents: creditCents - debitCents,
        balanceCents:
          row.balance !== null && row.balance !== undefined && Number.isFinite(row.balance)
            ? toCents(row.balance)
            : null,
      }
    }),
    openingCents,
    closingCents,
    opts.order,
  )
  const orderedRows = order === 'desc' ? [...transactions].reverse() : transactions

  const anomalous = new Set<string>()
  let runningCents = openingCents
  for (const row of orderedRows) {
    const { creditCents, debitCents } = getRowCreditDebitCents(row)
    const rowAmtCents = creditCents - debitCents
    const expectedRowBal = runningCents + rowAmtCents
    if (row.balance !== null && row.balance !== undefined && Number.isFinite(row.balance)) {
      const actualRowBal = toCents(row.balance)
      if (expectedRowBal !== actualRowBal) {
        anomalous.add(row.id)
      }
      runningCents = actualRowBal
    } else {
      runningCents = expectedRowBal
    }
  }

  // Pass 2: exact delta or sign-flip (delta / 2) matches when running balances are absent
  if (anomalous.size === 0) {
    const absDelta = Math.abs(deltaCents)
    for (const row of orderedRows) {
      const { creditCents, debitCents } = getRowCreditDebitCents(row)
      const rowAbsCents = Math.abs(creditCents - debitCents)
      if (rowAbsCents > 0 && (rowAbsCents === absDelta || rowAbsCents * 2 === absDelta)) {
        anomalous.add(row.id)
      }
    }
  }

  // Pass 3: fallback visual cue on the chronological last row
  if (anomalous.size === 0 && orderedRows.length > 0) {
    anomalous.add(orderedRows[orderedRows.length - 1]!.id)
  }

  return {
    status: 'mismatch',
    openingBalance: fromCents(openingCents),
    closingBalance: fromCents(closingCents),
    expectedClosing: fromCents(expectedClosingCents),
    totalCredits,
    totalDebits,
    netChange,
    delta: fromCents(deltaCents),
    deltaCents,
    anomalousRowIds: [...anomalous],
    message: `Reconciliation discrepancy of ${formatMoney(fromCents(deltaCents), currency)}. Inspect highlighted rows to resolve.`,
  }
}
