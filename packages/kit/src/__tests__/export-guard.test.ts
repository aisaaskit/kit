import { describe, expect, it } from 'vitest'
import {
  applyTierExportCap,
  formatMoneyCents,
  fromCents,
  neutralizeCsvCell,
  serializeSafeCsv,
  toCents,
} from '../export-guard.js'

describe('@aisaaskit/kit/export-guard', () => {
  it('neutralizes all CSV formula-injection triggers (=, +, -, @, \\t, \\r and space-prefixed formulas)', () => {
    expect(neutralizeCsvCell('=CMD|\' /C calc\'!A0')).toBe("'=CMD|' /C calc'!A0")
    expect(neutralizeCsvCell('+1+1')).toBe("'+1+1")
    expect(neutralizeCsvCell('-SUM(A1:A5)')).toBe("'-SUM(A1:A5)")
    expect(neutralizeCsvCell('@SUM(1+1)*cmd')).toBe("'@SUM(1+1)*cmd")
    expect(neutralizeCsvCell('\t=1+1')).toBe("'\t=1+1")
    expect(neutralizeCsvCell('\r=1+1')).toBe("'\r=1+1")
    expect(neutralizeCsvCell('  =HYPERLINK("https://evil.test")')).toBe(
      '\'  =HYPERLINK("https://evil.test")',
    )

    // Safe values pass through unchanged
    expect(neutralizeCsvCell('Normal text')).toBe('Normal text')
    expect(neutralizeCsvCell('  indented note')).toBe('  indented note')
    expect(neutralizeCsvCell(null)).toBe('')
    expect(neutralizeCsvCell(undefined)).toBe('')

    // Optional allowSignedNumbers preserves plain negative numbers while still blocking formulas
    expect(neutralizeCsvCell('-42.50', { allowSignedNumbers: true })).toBe('-42.50')
    expect(neutralizeCsvCell(-100, { allowSignedNumbers: true })).toBe('-100')
    expect(neutralizeCsvCell('-1+1', { allowSignedNumbers: true })).toBe("'-1+1")
  })

  it('serializeSafeCsv emits RFC 4180 CSV with formula neutralization, quoting, and optional UTF-8 BOM', () => {
    const csv = serializeSafeCsv(
      ['Name', 'Formula', 'Notes'],
      [
        ['Alice "Ace"', '=1+1', 'Line 1\nLine 2'],
        ['Bob, Jr.', '@SUM(A1:A2)', '+44 1234'],
      ],
      { includeBom: true },
    )

    expect(csv.startsWith('\uFEFF')).toBe(true)
    const withoutBom = csv.slice(1)
    expect(withoutBom).toBe(
      [
        'Name,Formula,Notes',
        '"Alice ""Ace""",\'=1+1,"Line 1\nLine 2"',
        '"Bob, Jr.",\'@SUM(A1:A2),\'+44 1234',
      ].join('\r\n'),
    )

    // Object row mapping + LF line endings + custom delimiter
    const objCsv = serializeSafeCsv(
      ['date', 'amount', 'memo'],
      [{ date: '2026-12-26', amount: -19.99, memo: '=EVIL()' }],
      { delimiter: ';', lineEnding: '\n', allowSignedNumbers: true },
    )
    expect(objCsv).toBe("date;amount;memo\n2026-12-26;-19.99;'=EVIL()")
  })

  it('handles exact integer cent arithmetic and multi-currency formatting without IEEE-754 drift', () => {
    expect(toCents(19.99)).toBe(1999)
    expect(toCents(0.1 + 0.2)).toBe(30)
    expect(toCents(1.005)).toBe(101)
    expect(toCents(-12.34)).toBe(-1234)
    expect(toCents('45.67')).toBe(4567)
    expect(Object.is(toCents(-0), 0)).toBe(true)
    expect(toCents(Number.NaN)).toBe(0)

    expect(fromCents(1999)).toBe(19.99)
    expect(fromCents(-1234)).toBe(-12.34)
    expect(Object.is(fromCents(-0), 0)).toBe(true)
    expect(fromCents(Number.POSITIVE_INFINITY)).toBe(0)

    expect(formatMoneyCents(1999, 'USD')).toBe('$19.99')
    expect(formatMoneyCents(-123456, 'USD')).toBe('-$1,234.56')
    expect(formatMoneyCents(2500, 'GBP')).toBe('£25.00')
    expect(formatMoneyCents(9950, 'EUR')).toBe('€99.50')
    expect(formatMoneyCents(null, 'USD')).toBe('—')
  })

  it('applyTierExportCap enforces uniform Free -> Pro paywall truncation and upgrade prompts', () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({ id: i + 1 }))

    const freeRes = applyTierExportCap(rows, {
      tier: 'free',
      freeMaxRows: 50,
      unitLabel: 'transactions',
      upgradeUrl: 'https://app.example.com/pricing',
    })
    expect(freeRes.items).toHaveLength(50)
    expect(freeRes.totalCount).toBe(120)
    expect(freeRes.exportedCount).toBe(50)
    expect(freeRes.truncated).toBe(true)
    expect(freeRes.remainingCount).toBe(70)
    expect(freeRes.cap).toBe(50)
    expect(freeRes.upgradePrompt).toContain('50 of 120 transactions')
    expect(freeRes.upgradePrompt).toContain('70 transactions')
    expect(freeRes.upgradePrompt).toContain('https://app.example.com/pricing')

    const proUncapped = applyTierExportCap(rows, {
      tier: 'pro',
      freeMaxRows: 50,
      unitLabel: 'transactions',
    })
    expect(proUncapped.items).toHaveLength(120)
    expect(proUncapped.truncated).toBe(false)
    expect(proUncapped.remainingCount).toBe(0)
    expect(proUncapped.cap).toBeNull()
    expect(proUncapped.upgradePrompt).toBeNull()

    const proCapped = applyTierExportCap(rows, {
      tier: 'pro',
      freeMaxRows: 50,
      proMaxRows: 100,
      unitLabel: 'rows',
    })
    expect(proCapped.exportedCount).toBe(100)
    expect(proCapped.truncated).toBe(true)
    expect(proCapped.remainingCount).toBe(20)
    expect(proCapped.upgradePrompt).not.toBeNull()
    expect(proCapped.upgradePrompt).not.toContain('Upgrade to Pro')
  })

  it('P1-11 & P1-12: blocks newline/whitespace/NBSP formula bypasses, preserves raw JS numbers & formatted negative currency, uses paid-tier whitelist, guards Object.prototype & zero-decimal currencies', () => {
    // P1-11a: Newline, space+tab, space+CR, and NBSP formula prefixes neutralized
    expect(neutralizeCsvCell('\n=1+1')).toBe("'\n=1+1")
    expect(neutralizeCsvCell(' \t=1+1')).toBe("' \t=1+1")
    expect(neutralizeCsvCell(' \r=1+1')).toBe("' \r=1+1")
    expect(neutralizeCsvCell('\u00A0=1+1')).toBe("'\u00A0=1+1")
    expect(neutralizeCsvCell('  \u00A0-SUM(A1)')).toBe("'  \u00A0-SUM(A1)")

    // P1-11b: Raw finite JS numbers (including negative) do not get leading apostrophe; formula strings still do
    expect(neutralizeCsvCell(-42.5)).toBe('-42.5')
    expect(neutralizeCsvCell(-0)).toBe('0')
    expect(neutralizeCsvCell(Number.NEGATIVE_INFINITY)).toBe("'-Infinity")
    expect(neutralizeCsvCell('-42.5')).toBe("'-42.5")
    expect(neutralizeCsvCell('-1+1')).toBe("'-1+1")

    // allowSignedNumbers allows formatted negative currency/numbers safely while blocking formulas
    expect(neutralizeCsvCell('-$1,234.56', { allowSignedNumbers: true })).toBe('-$1,234.56')
    expect(neutralizeCsvCell('-€99.50', { allowSignedNumbers: true })).toBe('-€99.50')
    expect(neutralizeCsvCell('-¥10,000', { allowSignedNumbers: true })).toBe('-¥10,000')
    expect(neutralizeCsvCell('-1,234.56', { allowSignedNumbers: true })).toBe('-1,234.56')
    expect(neutralizeCsvCell('-$1,234.56+1', { allowSignedNumbers: true })).toBe("'-$1,234.56+1")
    expect(neutralizeCsvCell('-$A$1', { allowSignedNumbers: true })).toBe("'-$A$1")
    expect(neutralizeCsvCell('-1.2.3', { allowSignedNumbers: true })).toBe("'-1.2.3")

    // P1-12a: Paid-tier whitelist fails closed for lapsed/unknown tiers
    const rows = Array.from({ length: 80 }, (_, i) => ({ id: i + 1 }))
    for (const nonPaid of ['canceled', 'past_due', 'expired', 'guest', 'starter', '']) {
      const res = applyTierExportCap(rows, { tier: nonPaid, freeMaxRows: 25 })
      expect(res.exportedCount, `tier "${nonPaid}" must fall back to free cap`).toBe(25)
      expect(res.truncated).toBe(true)
      expect(res.cap).toBe(25)
    }
    for (const paid of ['pro', 'team', 'business', 'enterprise']) {
      const res = applyTierExportCap(rows, { tier: paid, freeMaxRows: 25 })
      expect(res.exportedCount, `paid tier "${paid}" should be uncapped by default`).toBe(80)
      expect(res.truncated).toBe(false)
    }

    // P1-12b: Non-finite freeMaxRows falls back to DEFAULT_FREE_EXPORT_MAX_ROWS; negative clamps to 0
    expect(applyTierExportCap(rows, { tier: 'free', freeMaxRows: Number.NaN }).cap).toBe(50)
    expect(applyTierExportCap(rows, { tier: 'free', freeMaxRows: Number.POSITIVE_INFINITY }).cap).toBe(50)
    const negCap = applyTierExportCap(rows, { tier: 'free', freeMaxRows: -10 })
    expect(negCap.cap).toBe(0)
    expect(negCap.exportedCount).toBe(0)
    expect(applyTierExportCap(rows, { tier: 'pro', proMaxRows: -5 }).cap).toBe(0)

    // P1-12c: serializeSafeCsv ignores inherited Object.prototype keys
    const protoCsv = serializeSafeCsv(
      ['name', 'constructor', 'toString'],
      [{ name: 'Alice' }],
      { lineEnding: '\n' },
    )
    expect(protoCsv).toBe('name,constructor,toString\nAlice,,')

    // P1-12d: Zero-decimal currencies (JPY, KRW) formatted without dividing by 100 or decimal places
    expect(formatMoneyCents(1500, 'JPY')).toBe('¥1,500')
    expect(formatMoneyCents(-5000, 'KRW')).toBe('-₩5,000')
    expect(formatMoneyCents(-0, 'JPY')).toBe('¥0')
  })
})
