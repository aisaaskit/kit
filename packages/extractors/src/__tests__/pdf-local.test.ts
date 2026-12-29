import { describe, expect, it } from 'vitest'
import {
  extractTransactionsFromLines,
  fromCents,
  groupTextItemsIntoLines,
  groupTextItemsIntoStructuredLines,
  normalizeStatementDate,
  parseMoneyToken,
  parseStatementText,
  reconcileBalance,
  toCents,
  type PositionedTextItem,
} from '../pdf-local.js'

describe('@aisaaskit/extractors/pdf-local', () => {
  it('handles exact integer-cent math and currency token parsing without float drift', () => {
    expect(toCents(0.1) + toCents(0.2)).toBe(30)
    expect(fromCents(toCents(0.1) + toCents(0.2))).toBe(0.3)
    expect(toCents(19.99)).toBe(1999)
    expect(toCents(-0)).toBe(0)
    expect(toCents(Number.NaN)).toBe(0)

    expect(parseMoneyToken('$1,234.56')).toEqual({ value: 1234.56, explicitSign: false })
    expect(parseMoneyToken('(45.25)')).toEqual({ value: -45.25, explicitSign: true })
    expect(parseMoneyToken('120.00-')).toEqual({ value: -120, explicitSign: true })
    expect(parseMoneyToken('99.50 DR')).toEqual({ value: -99.5, explicitSign: true })
    expect(parseMoneyToken('500.00 CR')).toEqual({ value: 500, explicitSign: true })

    expect(normalizeStatementDate('11/05/2026')).toBe('2026-11-05')
    expect(normalizeStatementDate('28/11/2026')).toBe('2026-11-28')
    expect(normalizeStatementDate('14 Nov 2026')).toBe('2026-11-14')
  })

  it('groups pdfjs-dist transform items with Y-jitter tolerance and OCR top-down items across pages', () => {
    // Boundary-straddling Y values (100.4 and 100.6) stay on the same line with yTolerance=3
    const pdfItems: PositionedTextItem[] = [
      { str: '1,500.00', transform: [1, 0, 0, 1, 420, 100.6] },
      { str: '2026-11-02', transform: [1, 0, 0, 1, 40, 100.4] },
      { str: 'STRIPE PAYOUT', transform: [1, 0, 0, 1, 140, 101.2] },
      { str: 'Beginning Balance $1,000.00', transform: [1, 0, 0, 1, 40, 200] },
      { str: '2026-11-05', transform: [1, 0, 0, 1, 40, 80] },
      { str: 'AWS CLOUD', transform: [1, 0, 0, 1, 140, 80] },
      { str: '-125.40', transform: [1, 0, 0, 1, 320, 80] },
      { str: '2,374.60', transform: [1, 0, 0, 1, 420, 80] },
      { str: 'Ending Balance $2,374.60', transform: [1, 0, 0, 1, 40, 40] },
    ]

    const lines = groupTextItemsIntoLines(pdfItems, 3)
    expect(lines).toEqual([
      'Beginning Balance $1,000.00',
      '2026-11-02  STRIPE PAYOUT  1,500.00',
      '2026-11-05  AWS CLOUD  -125.40  2,374.60',
      'Ending Balance $2,374.60',
    ])

    // Multi-page OCR items (top-down coordinates) stay separated by page
    const ocrItems: PositionedTextItem[] = [
      { text: 'Row B', x: 10, y: 40, page: 1 },
      { text: 'Row A', x: 10, y: 10, page: 1 },
      { text: 'Page 2 Header', x: 10, y: 12, page: 2 },
    ]
    const structured = groupTextItemsIntoStructuredLines(ocrItems, {
      yTolerance: 2,
      yDirection: 'top-down',
    })
    expect(structured.map((l) => `${l.page}:${l.text}`)).toEqual([
      '1:Row A',
      '1:Row B',
      '2:Page 2 Header',
    ])
  })

  it('reconstructs PDF statement lines, extracts transactions, and reconciles to the exact cent', () => {
    const rawLines = [
      'Chase Business Checking Account •••• 4821',
      'Beginning Balance  $1,000.00',
      '2026-11-02  STRIPE PAYOUT SETTLEMENT  +500.10  1,500.10',
      '2026-11-04  AWS CLOUD SERVICES  200.20  1,299.90',
      '2026-11-09  COFFEE ROASTERS  0.07  1,299.83',
      'Ending Balance  $1,299.83',
    ]

    const extracted = extractTransactionsFromLines(rawLines)
    expect(extracted.bankId).toBe('chase')
    expect(extracted.accountMask).toBe('•••• 4821')
    expect(extracted.isLikelyScanned).toBe(false)
    expect(extracted.transactions).toHaveLength(3)
    expect(extracted.transactions[0]?.credit).toBe(500.1)
    expect(extracted.transactions[1]?.debit).toBe(200.2)
    expect(extracted.transactions[2]?.debit).toBe(0.07)

    const proof = reconcileBalance(
      extracted.transactions,
      extracted.openingBalance,
      extracted.closingBalance,
    )
    expect(proof.status).toBe('reconciled')
    expect(proof.delta).toBe(0)
    expect(proof.deltaCents).toBe(0)
    expect(proof.anomalousRowIds).toEqual([])
    expect(proof.expectedClosing).toBe(1299.83)
  })

  it('pinpoints anomalousRowIds via running-balance break (Pass 1) and sign-flip detection (Pass 2)', () => {
    // Pass 1: Running balance continuity catches the exact bad row
    const pass1 = reconcileBalance(
      [
        { id: 'tx-1', credit: 500, debit: 0, balance: 1500 },
        { id: 'tx-2', credit: 0, debit: 200, balance: 1250 }, // off by $50!
        { id: 'tx-3', credit: 100, debit: 0, balance: 1350 },
      ],
      1000,
      1350,
    )
    expect(pass1.status).toBe('mismatch')
    expect(pass1.deltaCents).toBe(5000)
    expect(pass1.anomalousRowIds).toEqual(['tx-2'])

    // Pass 2: No running balances, single row had debit/credit sign flipped (2 * 75 = 150 delta)
    const pass2 = reconcileBalance(
      [
        { id: 'tx-1', credit: 500, debit: 0, balance: null },
        { id: 'tx-2', credit: 75, debit: 0, balance: null }, // should have been debit 75 -> delta +150
        { id: 'tx-3', credit: 0, debit: 20, balance: null },
      ],
      1000,
      1405,
    )
    expect(pass2.status).toBe('mismatch')
    expect(pass2.delta).toBe(150)
    expect(pass2.anomalousRowIds).toEqual(['tx-2'])

    // Incomplete balances
    const incomplete = reconcileBalance([{ id: 'tx-1', credit: 10, debit: 0 }], 100, null)
    expect(incomplete.status).toBe('incomplete')
    expect(incomplete.expectedClosing).toBe(110)
  })

  it('supports CSV paste parsing and detects scanned empty PDFs', () => {
    const csv = parseStatementText(
      [
        'Date,Description,Amount,Balance',
        '2026-11-01,Client Payment,250.00,1250.00',
        '2026-11-02,Cloud Hosting,-50.00,1200.00',
      ].join('\n'),
    )
    expect(csv.transactions).toHaveLength(2)
    expect(csv.openingBalance).toBe(1000)
    expect(csv.closingBalance).toBe(1200)

    const scanned = extractTransactionsFromLines(['Page 1'])
    expect(scanned.isLikelyScanned).toBe(true)
    expect(scanned.transactions).toHaveLength(0)
  })

  it('parses European decimal formats (€12,50, €1.234,56, 1 234,56), rejects malformed groupings, and rounds half-up in toCents', () => {
    // IEEE-754 half-up rounding in toCents
    expect(toCents(1.005)).toBe(101)
    expect(toCents(-1.005)).toBe(-101)
    expect(toCents(35.855)).toBe(3586)

    // European formats
    expect(parseMoneyToken('€12,50')).toEqual({ value: 12.5, explicitSign: false })
    expect(parseMoneyToken('€1.234,56')).toEqual({ value: 1234.56, explicitSign: false })
    expect(parseMoneyToken('1 234,56')).toEqual({ value: 1234.56, explicitSign: false })
    expect(parseMoneyToken('-€1.234,56')).toEqual({ value: -1234.56, explicitSign: true })
    expect(parseMoneyToken('(€12,50)')).toEqual({ value: -12.5, explicitSign: true })
    expect(parseMoneyToken('12,50 €')).toEqual({ value: 12.5, explicitSign: false })

    // US format preserved
    expect(parseMoneyToken('$1,234.56')).toEqual({ value: 1234.56, explicitSign: false })

    // Malformed comma/dot groupings rejected instead of silently stripping commas
    expect(parseMoneyToken('1,23.45')).toBeNull()
    expect(parseMoneyToken('1,234,56')).toBeNull()
    expect(parseMoneyToken('12,3456')).toBeNull()
    expect(parseMoneyToken('1.234.56')).toBeNull()
    expect(parseMoneyToken('1,2')).toBeNull()

    // Full European statement extraction & reconciliation
    const euStatement = extractTransactionsFromLines([
      'Revolut EUR Business Statement',
      'Opening Balance  €1.000,00',
      '2026-11-02  CLIENT SEPA TRANSFER  +€1.234,56  €2.234,56',
      '2026-11-03  BERLIN CAFE  -€12,50  €2.222,06',
      'Closing Balance  €2.222,06',
    ])
    expect(euStatement.currency).toBe('EUR')
    expect(euStatement.openingBalance).toBe(1000)
    expect(euStatement.closingBalance).toBe(2222.06)
    expect(euStatement.transactions).toHaveLength(2)
    expect(euStatement.transactions[0]?.credit).toBe(1234.56)
    expect(euStatement.transactions[1]?.debit).toBe(12.5)

    const euProof = reconcileBalance(
      euStatement.transactions,
      euStatement.openingBalance,
      euStatement.closingBalance,
      { currency: 'EUR' },
    )
    expect(euProof.status).toBe('reconciled')
    expect(euProof.deltaCents).toBe(0)
    expect(euProof.anomalousRowIds).toEqual([])
  })

  it('reconciles newest-first (reverse chronological) Chase/Amex/CSV statements cleanly with 0 false anomalies', () => {
    // 1. Newest-first PDF text statement without explicit Opening/Closing headers (unsigned 2-token lines)
    const chaseDescLines = [
      'Chase Business Checking Account •••• 9912',
      '2026-11-09  COFFEE ROASTERS  10.00  1,290.00',
      '2026-11-04  AWS CLOUD SERVICES  200.00  1,300.00',
      '2026-11-02  STRIPE PAYOUT  500.00  1,500.00',
    ]
    const extracted = extractTransactionsFromLines(chaseDescLines)
    expect(extracted.transactions).toHaveLength(3)
    expect(extracted.openingBalance).toBe(1000)
    expect(extracted.closingBalance).toBe(1290)
    expect(extracted.statementPeriod).toBe('2026-11-02 to 2026-11-09')

    const proof = reconcileBalance(
      extracted.transactions,
      extracted.openingBalance,
      extracted.closingBalance,
    )
    expect(proof.status).toBe('reconciled')
    expect(proof.deltaCents).toBe(0)
    expect(proof.anomalousRowIds).toEqual([])

    // 2. Newest-first CSV statement
    const descCsv = parseStatementText(
      [
        'Date,Description,Amount,Balance',
        '2026-11-05,Coffee,-10.00,1290.00',
        '2026-11-02,AWS,-200.00,1300.00',
        '2026-11-01,Client Deposit,500.00,1500.00',
      ].join('\n'),
    )
    expect(descCsv.openingBalance).toBe(1000)
    expect(descCsv.closingBalance).toBe(1290)
    expect(descCsv.statementPeriod).toBe('2026-11-01 to 2026-11-05')
    const csvProof = reconcileBalance(
      descCsv.transactions,
      descCsv.openingBalance,
      descCsv.closingBalance,
    )
    expect(csvProof.status).toBe('reconciled')
    expect(csvProof.anomalousRowIds).toEqual([])

    // 3. Newest-first Pass-1 anomaly localization pinpoints ONLY the single corrupted row (even on same-day rows!)
    const descMismatch = reconcileBalance(
      [
        { id: 'tx-newest', date: '2026-11-05', debit: 10, credit: 0, balance: 1290 },
        { id: 'tx-bad', date: '2026-11-05', debit: 150, credit: 0, balance: 1300 }, // should be debit 200 -> off by $50
        { id: 'tx-oldest', date: '2026-11-05', debit: 0, credit: 500, balance: 1500 },
      ],
      1000,
      1290,
    )
    expect(descMismatch.status).toBe('mismatch')
    expect(descMismatch.deltaCents).toBe(5000)
    expect(descMismatch.anomalousRowIds).toEqual(['tx-bad'])

    // Explicit order: 'desc' option works directly
    const explicitDesc = reconcileBalance(
      [
        { id: 'r1', debit: 10, credit: 0, balance: 1290 },
        { id: 'r2', debit: 150, credit: 0, balance: 1300 },
        { id: 'r3', debit: 0, credit: 500, balance: 1500 },
      ],
      1000,
      1290,
      { order: 'desc' },
    )
    expect(explicitDesc.anomalousRowIds).toEqual(['r2'])
  })

  it('skips dated Balance brought/carried forward lines and preserves negative debit values in reconcileBalance', () => {
    const barclaysLines = [
      'Barclays UK Business Account •••• 7731',
      '01 Nov 2026  Balance brought forward  1,000.00',
      '05 Nov 2026  CLIENT INVOICE PAYMENT  +500.00  1,500.00',
      '12 Nov 2026  OFFICE RENT  -150.00  1,350.00',
      '30 Nov 2026  Balance carried forward  1,350.00',
    ]
    const extracted = extractTransactionsFromLines(barclaysLines)
    expect(extracted.openingBalance).toBe(1000)
    expect(extracted.closingBalance).toBe(1350)
    expect(extracted.transactions).toHaveLength(2)
    expect(extracted.transactions.some((t) => /brought forward|carried forward/i.test(t.description))).toBe(
      false,
    )

    const proof = reconcileBalance(
      extracted.transactions,
      extracted.openingBalance,
      extracted.closingBalance,
      { currency: 'GBP' },
    )
    expect(proof.status).toBe('reconciled')
    expect(proof.deltaCents).toBe(0)

    // Negative debit values passed to reconcileBalance must NOT be zeroed out by Math.max(0, ...)
    const negDebitProof = reconcileBalance(
      [
        { id: 'tx-1', credit: 500, debit: 0, balance: 1500 },
        { id: 'tx-2', credit: 0, debit: -150, balance: 1350 },
      ],
      1000,
      1350,
    )
    expect(negDebitProof.status).toBe('reconciled')
    expect(negDebitProof.totalDebits).toBe(150)
    expect(negDebitProof.deltaCents).toBe(0)
  })

  it('uses a strictly transitive sort comparator in groupTextItemsIntoStructuredLines under dense Y-jitter', () => {
    // Items designed to trigger cycles in a non-transitive tolerance-based sort comparator
    const jitterItems: PositionedTextItem[] = []
    for (let i = 0; i < 30; i += 1) {
      jitterItems.push({
        text: `C${i}`,
        x: (i % 3) * 100 + (30 - i),
        y: 500 - i * 1.5,
      })
    }
    const structured = groupTextItemsIntoStructuredLines(jitterItems, {
      yTolerance: 3,
      yDirection: 'bottom-up',
    })
    expect(structured.length).toBeGreaterThan(0)
    // Every cluster's items must be strictly sorted by x ascending, and cluster Ys descending
    for (let i = 0; i < structured.length; i += 1) {
      const line = structured[i]!
      for (let j = 1; j < line.items.length; j += 1) {
        expect(line.items[j]!.x).toBeGreaterThanOrEqual(line.items[j - 1]!.x)
      }
      if (i > 0) {
        expect(line.y).toBeLessThanOrEqual(structured[i - 1]!.y)
      }
    }
  })

  it('Round-2 regression: does not steal next-column currency symbol or minus sign across columns ($100.00  $-50.00 / €12,50  €-50,00)', () => {
    const usExtracted = extractTransactionsFromLines([
      'Opening Balance $50.00',
      '2026-03-01  Overdraft Fee  $100.00  $-50.00',
      'Closing Balance $-50.00',
    ])
    expect(usExtracted.transactions).toHaveLength(1)
    expect(usExtracted.transactions[0]!.debit).toBe(100)
    expect(usExtracted.transactions[0]!.balance).toBe(-50)
    expect(
      reconcileBalance(
        usExtracted.transactions,
        usExtracted.openingBalance,
        usExtracted.closingBalance,
      ).status,
    ).toBe('reconciled')

    const euExtracted = extractTransactionsFromLines([
      'Opening Balance €-37,50',
      '2026-03-01  Overdraft Fee  €12,50  €-50,00',
      'Closing Balance €-50,00',
    ])
    expect(euExtracted.transactions).toHaveLength(1)
    expect(euExtracted.transactions[0]!.debit).toBe(12.5)
    expect(euExtracted.transactions[0]!.balance).toBe(-50)
    expect(
      reconcileBalance(
        euExtracted.transactions,
        euExtracted.openingBalance,
        euExtracted.closingBalance,
        { currency: 'EUR' },
      ).status,
    ).toBe('reconciled')
  })

  it('P0-6: matches CSV debit/credit columns by whole words/phrases without false-matching "in"/"out" substrings or reusing date/balance/description columns', () => {
    const ukCsv = parseStatementText(
      [
        'Booking Date,Transaction Info,Account Routing,Money Out (£),Money In (£),Running Balance',
        '11/01,Client Invoice,00-11-22,,500.00,1500.00',
        '11/03,Cloud Server,00-11-22,120.00,,1380.00',
      ].join('\n'),
    )
    const currentYear = new Date().getUTCFullYear()
    expect(ukCsv.transactions).toHaveLength(2)
    expect(ukCsv.transactions[0]).toMatchObject({
      date: `${currentYear}-11-01`,
      description: 'Client Invoice',
      debit: 0,
      credit: 500,
      amount: 500,
      balance: 1500,
    })
    expect(ukCsv.transactions[1]).toMatchObject({
      date: `${currentYear}-11-03`,
      description: 'Cloud Server',
      debit: 120,
      credit: 0,
      amount: -120,
      balance: 1380,
    })
    expect(
      reconcileBalance(ukCsv.transactions, ukCsv.openingBalance, ukCsv.closingBalance).status,
    ).toBe('reconciled')

    // Paid Out / Paid In columns with Ending Balance (contains "in") must NOT alias Ending Balance as credit
    const paidCsv = parseStatementText(
      [
        'Date,Description,Paid Out,Paid In,Ending Balance',
        '2026-12-01,Office Supplies,45.00,,955.00',
        '2026-12-02,Stripe Payout,,200.00,1155.00',
      ].join('\n'),
    )
    expect(paidCsv.transactions[0]).toMatchObject({ debit: 45, credit: 0, balance: 955 })
    expect(paidCsv.transactions[1]).toMatchObject({ debit: 0, credit: 200, balance: 1155 })
  })
})
