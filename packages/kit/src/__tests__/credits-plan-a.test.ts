import { describe, expect, it } from 'vitest'
import {
  InMemoryCreditsLedgerStore,
  CreditsLedger,
  parsePaddleSignedAmountMinor,
  computeProRataRefundCredits,
  resolvePlanAQuotaOrCredits,
} from '../credits.js'
import { renderAccountCreditsPanelHtml } from '../billing-ui.js'

describe('@aisaaskit/kit Plan A & Paddle signed refund helpers', () => {
  it('parses signed and unsigned Paddle minor-unit amounts safely', () => {
    expect(parsePaddleSignedAmountMinor('-1450')).toBe(1450)
    expect(parsePaddleSignedAmountMinor('+750')).toBe(750)
    expect(parsePaddleSignedAmountMinor('750')).toBe(750)
    expect(parsePaddleSignedAmountMinor(-999)).toBe(999)
    expect(parsePaddleSignedAmountMinor('0')).toBeNull()
    expect(parsePaddleSignedAmountMinor('invalid')).toBeNull()
    expect(parsePaddleSignedAmountMinor(null)).toBeNull()
  })

  it('computes pro-rata partial and full refund clawback credits', () => {
    expect(
      computeProRataRefundCredits({
        grantedCredits: 300,
        paidAmountMinor: 2900,
        refundAmountMinor: 1450,
      }),
    ).toBe(150)
    expect(
      computeProRataRefundCredits({
        grantedCredits: 300,
        paidAmountMinor: 2900,
        refundAmountMinor: 100,
        isFullRefund: true,
      }),
    ).toBe(300)
  })

  it('routes paid users through Plan A single-pool credits and free users to daily quota', async () => {
    const store = new InMemoryCreditsLedgerStore()
    const ledger = new CreditsLedger(store)
    await ledger.grant({
      grantId: 'sub:1',
      accountId: 'acc_1',
      amount: 10,
      source: 'subscription',
    })

    const freeDecision = await resolvePlanAQuotaOrCredits({
      accountId: null,
      isPaidPlan: false,
      cost: 2,
      action: 'scan',
      ledger,
    })
    expect(freeDecision.mode).toBe('free_daily_quota')

    const paidDecision = await resolvePlanAQuotaOrCredits({
      accountId: 'acc_1',
      isPaidPlan: true,
      cost: 3,
      action: 'scan',
      ledger,
    })
    expect(paidDecision.mode).toBe('credits')
    expect(paidDecision.allowed).toBe(true)
    if (paidDecision.mode === 'credits' && paidDecision.allowed) {
      await paidDecision.commit()
      expect((await ledger.getBalance('acc_1')).available).toBe(7)
    }

    const depleted = await resolvePlanAQuotaOrCredits({
      accountId: 'acc_1',
      isPaidPlan: true,
      cost: 50,
      action: 'heavy_scan',
      ledger,
    })
    expect(depleted.mode).toBe('credits')
    expect(depleted.allowed).toBe(false)
    if (depleted.mode === 'credits' && !depleted.allowed) {
      expect(depleted.httpStatus).toBe(402)
      expect(depleted.available).toBe(7)
    }
  })

  it('renders zero-CLS XSS-safe /account Credits panel HTML', () => {
    const html = renderAccountCreditsPanelHtml({
      available: 549,
      buckets: [
        { source: 'subscription', remaining: 249, initial: 250, expiresAt: '2027-01-24T00:00:00Z', rolloverCap: 150 },
        { source: 'topup', remaining: 300, initial: 300, expiresAt: null },
      ],
      costs: [{ action: 'Copy <Audit>', credits: 1 }],
      ledger: [{ entryType: 'grant', delta: 300, reason: 'topup', createdAt: '2026-12-25T00:00:00Z' }],
      topupConfigured: true,
    })
    expect(html).toContain('549')
    expect(html).toContain('Monthly Pro pool')
    expect(html).toContain('Top-up pack (never expires)')
    expect(html).toContain('Copy &lt;Audit&gt;')
    expect(html).toContain('data-credits-topup="/api/credits/checkout"')
  })
})
