import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { AisaasError } from '@aisaaskit/core'
import { createNodeSqliteAdapter } from '../adapters.js'
import {
  mountAccountPage,
  mountBillingPage,
  type UiElement,
  type UiFetch,
} from '../billing-ui.js'
import { createCommerce, type CommerceDb, type CommerceStatement } from '../commerce.js'
import {
  buildCreditsLedgerSchemaStatements,
  calculateModelCredits,
  composeCommerceHooks,
  createCommerceCreditsHooks,
  createCreditsLedger,
  InMemoryCreditsLedgerStore,
  SqlCreditsLedgerStore,
  type CreditsLedger,
} from '../credits.js'
import * as kit from '../index.js'

function createSqliteBackedLedger(nowFn: () => number): {
  db: DatabaseSync
  ledger: CreditsLedger
} {
  const db = new DatabaseSync(':memory:')
  const adapter = createNodeSqliteAdapter(db)
  const store = new SqlCreditsLedgerStore(adapter)
  const ledger = createCreditsLedger(store, { now: nowFn })
  return { db, ledger }
}

function createSqliteCommerceDb(db: DatabaseSync): CommerceDb {
  const wrapStmt = (sql: string, bound: unknown[] = []): CommerceStatement => ({
    bind(...values: unknown[]) {
      return wrapStmt(sql, values)
    },
    run() {
      const res = db.prepare(sql).run(...(bound as never[]))
      return { success: true, meta: { changes: Number(res.changes ?? 0) } }
    },
    all() {
      const results = db.prepare(sql).all(...(bound as never[]))
      return { results }
    },
    first<T = unknown>() {
      const row = db.prepare(sql).get(...(bound as never[]))
      return (row ?? null) as T | null
    },
  })
  return {
    prepare(query: string) {
      return wrapStmt(query)
    },
    batch(statements: CommerceStatement[]) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const out = statements.map((s) => s.run())
        db.exec('COMMIT')
        return out
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
  }
}

describe('@aisaaskit/kit/credits', () => {
  it('exports credits namespace and named helpers from root @aisaaskit/kit', () => {
    expect(kit.credits).toBeDefined()
    expect(typeof kit.createCreditsLedger).toBe('function')
    expect(typeof kit.createCommerceCreditsHooks).toBe('function')
    expect(typeof kit.composeCommerceHooks).toBe('function')
    expect(typeof kit.calculateModelCredits).toBe('function')
  })

  it('builds portable DDL statements for sqlite, postgres, and mysql and validates tablePrefix', () => {
    const sqlite = buildCreditsLedgerSchemaStatements('aisaas_', 'sqlite')
    const pg = buildCreditsLedgerSchemaStatements('app_', 'postgres')
    const mysql = buildCreditsLedgerSchemaStatements('app_', 'mysql')

    expect(sqlite.length).toBe(7)
    expect(pg.length).toBe(7)
    expect(mysql.length).toBe(3)
    expect(mysql[0]).toContain('VARCHAR(255) PRIMARY KEY')
    expect(pg[0]).toContain('CREATE TABLE IF NOT EXISTS app_credit_grants')
    expect(() => buildCreditsLedgerSchemaStatements('bad-prefix!', 'sqlite')).toThrow(AisaasError)
  })

  for (const backendName of ['memory', 'node:sqlite'] as const) {
    describe(`store parity (${backendName})`, () => {
      const makeLedger = async (clock: { now: number }) => {
        if (backendName === 'memory') {
          const ledger = createCreditsLedger(new InMemoryCreditsLedgerStore(), {
            now: () => clock.now,
          })
          await ledger.init()
          return ledger
        }
        const { ledger } = createSqliteBackedLedger(() => clock.now)
        await ledger.init()
        return ledger
      }

      it('enforces FIFO expiry priority (soonest-expiring first, permanent top-up last) and partial settle refund', async () => {
        const DAY = 24 * 60 * 60 * 1000
        const clock = { now: Date.UTC(2026, 11, 1, 0, 0, 0) }
        const ledger = await makeLedger(clock)

        // Permanent top-up granted FIRST in time (must still be consumed LAST)
        const topup = await ledger.grant({
          grantId: 'topup_1',
          accountId: 'acct_1',
          amount: 100,
          source: 'topup',
          planId: 'pack_100',
          sourceRef: 'txn_topup_1',
          expiresAtMs: null,
        })
        expect(topup.granted).toBe(true)
        expect(topup.balanceAfter).toBe(100)

        // Duplicate grantId is strictly idempotent
        const dup = await ledger.grant({
          grantId: 'topup_1',
          accountId: 'acct_1',
          amount: 100,
          source: 'topup',
        })
        expect(dup.granted).toBe(false)
        expect(dup.alreadyExists).toBe(true)
        expect(dup.balanceAfter).toBe(100)

        // Subscription grant expiring in 30 days
        await ledger.grant({
          grantId: 'sub_dec',
          accountId: 'acct_1',
          amount: 50,
          source: 'subscription',
          planId: 'pro_monthly',
          sourceRef: 'txn_sub_dec',
          ttlMs: 30 * DAY,
          rolloverCap: 20,
        })

        // Promo grant expiring in 5 days (must be consumed FIRST)
        await ledger.grant({
          grantId: 'promo_5d',
          accountId: 'acct_1',
          amount: 20,
          source: 'promo',
          ttlMs: 5 * DAY,
        })

        const bal0 = await ledger.getBalance('acct_1')
        expect(bal0.available).toBe(170)
        expect(bal0.activeGrants.map((g) => g.grantId)).toEqual(['promo_5d', 'sub_dec', 'topup_1'])
        expect(bal0.nextExpiresAtMs).toBe(clock.now + 5 * DAY)

        // Reserve 80 credits -> takes 20 from promo_5d, 50 from sub_dec, 10 from topup_1
        const res = await ledger.reserve({
          operationId: 'op_1',
          accountId: 'acct_1',
          feature: 'ai_audit',
          amount: 80,
        })
        expect(res.allocations).toEqual([
          { grantId: 'promo_5d', amount: 20 },
          { grantId: 'sub_dec', amount: 50 },
          { grantId: 'topup_1', amount: 10 },
        ])

        // Retry reserve with same operationId -> idempotent
        const resRetry = await ledger.reserve({
          operationId: 'op_1',
          accountId: 'acct_1',
          feature: 'ai_audit',
          amount: 80,
        })
        expect(resRetry.amount).toBe(80)
        expect((await ledger.getBalance('acct_1')).available).toBe(90)
        expect((await ledger.getBalance('acct_1')).reserved).toBe(80)

        // Partial commit: actual usage was only 35 credits -> consumes 20 promo + 15 sub,
        // and refunds 35 back to sub_dec and 10 back to permanent topup_1!
        const committed = await ledger.commit('op_1', {
          actualAmount: 35,
          modelId: 'gemini-2.5-flash',
          costUsd: 0.012,
        })
        expect(committed.settledAmount).toBe(35)
        expect(committed.refundedReserveAmount).toBe(45)
        expect(committed.alreadySettled).toBe(false)
        expect(committed.balanceAfter).toBe(135)

        expect((await ledger.getGrant('promo_5d'))?.remainingAmount).toBe(0)
        expect((await ledger.getGrant('sub_dec'))?.remainingAmount).toBe(35)
        expect((await ledger.getGrant('topup_1'))?.remainingAmount).toBe(100)

        // Idempotent commit replay
        const commitReplay = await ledger.commit('op_1', { actualAmount: 35 })
        expect(commitReplay.alreadySettled).toBe(true)
        expect(commitReplay.balanceAfter).toBe(135)

        const entries = await ledger.listLedger('acct_1')
        expect(entries.some((e) => e.entryType === 'consume' && e.delta === -35 && e.modelId === 'gemini-2.5-flash')).toBe(true)
      })

      it('prevents oversell under concurrent reserves and reclaims released/expired holds', async () => {
        const clock = { now: Date.UTC(2026, 11, 1, 0, 0, 0) }
        const ledger = await makeLedger(clock)
        await ledger.grant({
          grantId: 'g1',
          accountId: 'acct_race',
          amount: 100,
          source: 'topup',
        })

        // 5 concurrent 30-credit reserves on 100 balance -> exactly 3 succeed, 2 fail
        const settled = await Promise.allSettled(
          [1, 2, 3, 4, 5].map((i) =>
            ledger.reserve({
              operationId: `race_op_${i}`,
              accountId: 'acct_race',
              feature: 'generate',
              amount: 30,
              ttlMs: 60_000,
            }),
          ),
        )
        const okOps = settled.filter((r) => r.status === 'fulfilled')
        const failOps = settled.filter((r) => r.status === 'rejected')
        expect(okOps.length).toBe(3)
        expect(failOps.length).toBe(2)
        for (const f of failOps) {
          expect(f.reason).toBeInstanceOf(AisaasError)
          expect((f.reason as AisaasError).code).toBe('QUOTA_EXCEEDED')
          expect((f.reason as AisaasError).details?.code).toBe('INSUFFICIENT_CREDITS')
        }

        const balMid = await ledger.getBalance('acct_race')
        expect(balMid.available).toBe(10)
        expect(balMid.reserved).toBe(90)

        // Release one manually
        const firstOpId = (okOps[0] as PromiseFulfilledResult<{ operationId: string }>).value.operationId
        await ledger.release(firstOpId, 'provider_502')
        expect((await ledger.getBalance('acct_race')).available).toBe(40)

        // Advance past TTL and reclaim remaining 2 orphaned holds
        clock.now += 61_000
        const reclaimed = await ledger.reclaimExpiredReservations()
        expect(reclaimed.length).toBe(2)
        expect((await ledger.getBalance('acct_race')).available).toBe(100)
        expect((await ledger.getBalance('acct_race')).reserved).toBe(0)
      })

      it('expires subscription grants with capped rollover and non-compounding rollover grants', async () => {
        const DAY = 24 * 60 * 60 * 1000
        const clock = { now: Date.UTC(2026, 11, 1, 0, 0, 0) }
        const ledger = await makeLedger(clock)

        await ledger.grant({
          grantId: 'sub_nov',
          accountId: 'acct_roll',
          amount: 200,
          source: 'subscription',
          planId: 'pro_monthly',
          ttlMs: 30 * DAY,
          rolloverCap: 50,
        })
        // Consume 80 -> 120 unused
        await ledger.reserve({ operationId: 'op_use', accountId: 'acct_roll', feature: 'scan', amount: 80 })
        await ledger.commit('op_use')

        // Move past expiry
        clock.now += 31 * DAY
        const res = await ledger.expireGrants({ accountId: 'acct_roll' })
        expect(res.expiredGrants).toBe(1)
        expect(res.expiredCredits).toBe(70)
        expect(res.rolledOverGrants).toBe(1)
        expect(res.rolledOverCredits).toBe(50)

        const bal = await ledger.getBalance('acct_roll')
        expect(bal.available).toBe(50)
        expect(bal.activeGrants[0]?.source).toBe('rollover')
        expect(bal.activeGrants[0]?.rolloverCap).toBe(0)

        // Move past rollover grant expiry -> does NOT roll over a second time
        clock.now += 32 * DAY
        const res2 = await ledger.expireGrants({ accountId: 'acct_roll' })
        expect(res2.expiredCredits).toBe(50)
        expect(res2.rolledOverCredits).toBe(0)
        expect((await ledger.getBalance('acct_roll')).available).toBe(0)
      })

      it('supports idempotent full & partial refund clawback and tracks already-spent shortfall', async () => {
        const clock = { now: Date.UTC(2026, 11, 1, 0, 0, 0) }
        const ledger = await makeLedger(clock)

        await ledger.grant({
          grantId: 'pay:txn_1',
          accountId: 'acct_cb',
          amount: 200,
          source: 'topup',
          sourceRef: 'txn_1',
        })
        // User spends 70 credits before requesting partial refund of 50 credits
        await ledger.reserve({ operationId: 'op_cb_1', accountId: 'acct_cb', feature: 'run', amount: 70 })
        await ledger.commit('op_cb_1')

        const partial = await ledger.clawbackBySourceRef({
          eventId: 'evt_refund_partial',
          accountId: 'acct_cb',
          sourceRef: 'txn_1',
          amount: 50,
          reason: 'partial_refund',
        })
        expect(partial.alreadyProcessed).toBe(false)
        expect(partial.clawedBack).toBe(50)
        expect(partial.unrecoveredShortfall).toBe(0)
        expect(partial.balanceAfter).toBe(80)

        // Replay partial refund event -> idempotent no-op
        const partialReplay = await ledger.clawbackBySourceRef({
          eventId: 'evt_refund_partial',
          accountId: 'acct_cb',
          sourceRef: 'txn_1',
          amount: 50,
        })
        expect(partialReplay.alreadyProcessed).toBe(true)
        expect(partialReplay.balanceAfter).toBe(80)

        // Full chargeback on remaining 80 (initial was 200 -> 120 shortfall)
        const full = await ledger.clawbackBySourceRef({
          eventId: 'evt_chargeback_full',
          accountId: 'acct_cb',
          sourceRef: 'txn_1',
          reason: 'chargeback',
        })
        expect(full.clawedBack).toBe(80)
        expect(full.unrecoveredShortfall).toBe(120)
        expect(full.balanceAfter).toBe(0)
        expect((await ledger.getGrant('pay:txn_1'))?.revokedAtMs).not.toBeNull()
      })
    })
  }

  it('calculates multi-model credit multipliers and enforces gross margin floor', () => {
    const fast = calculateModelCredits({ baseCredits: 2, modelId: 'gemini-2.5-flash-lite' })
    expect(fast.credits).toBe(2)
    expect(fast.marginFloorTriggered).toBe(false)

    const reasoning = calculateModelCredits({ baseCredits: 2, modelId: 'gemini-2.5-pro' })
    expect(reasoning.credits).toBe(10)
    expect(reasoning.multiplierApplied).toBe(5)

    // Vendor cost $0.18 at 70% gross margin requires $0.60 revenue -> at $0.05/credit = 12 credits
    const marginProtected = calculateModelCredits({
      baseCredits: 2,
      modelId: 'gpt-4o-mini',
      estimatedCostUsd: 0.18,
      usdPerCredit: 0.05,
      targetGrossMargin: 0.7,
    })
    expect(marginProtected.marginFloorCredits).toBe(12)
    expect(marginProtected.credits).toBe(12)
    expect(marginProtected.marginFloorTriggered).toBe(true)
  })

  it('integrates with commerce.ts webhooks, /api/account/me, and billing-ui.ts Pro top-up purchase flow', async () => {
    const sqlite = new DatabaseSync(':memory:')
    const commerceDb = createSqliteCommerceDb(sqlite)
    const clock = { now: Date.UTC(2026, 11, 24, 12, 0, 0) }

    const creditsHooks = createCommerceCreditsHooks({
      welcomeCredits: 15,
      defaultSubscriptionRolloverCap: 50,
      now: () => clock.now,
    })
    let customCalled = false
    const composed = composeCommerceHooks(creditsHooks, {
      onPaymentConfirmed() {
        customCalled = true
      },
      extendAccountMe() {
        return { custom_flag: true }
      },
    })

    const plans = [
      {
        id: 'pro_monthly',
        label: 'Pro Monthly',
        mode: 'subscription' as const,
        interval: 'month' as const,
        amountCents: 1900,
        priceEnvKey: 'PADDLE_PRICE_PRO',
        credits: 200,
        rolloverCap: 50,
      },
      {
        id: 'pack_500',
        label: '500 Credit Top-Up Pack',
        mode: 'one_time' as const,
        amountCents: 1500,
        priceEnvKey: 'PADDLE_PRICE_PACK_500',
        grantsPro: false,
        credits: 500,
      },
    ]

    const commerce = createCommerce({
      plans,
      hooks: composed,
    })

    // 1. Verify getAvailablePlans exposes repeatable/grants_pro/credits cleanly
    const avail = commerce.getAvailablePlans({
      ENVIRONMENT: 'sandbox',
      PADDLE_ENV: 'sandbox',
      PADDLE_API_KEY: 'apikey_test',
      PADDLE_WEBHOOK_SECRET: 'whsec_test',
      PADDLE_CLIENT_TOKEN: 'test_token_123',
      PADDLE_PRICE_PRO: 'pri_pro',
      PADDLE_PRICE_PACK_500: 'pri_pack_500',
    })
    expect(avail[0]).toMatchObject({ id: 'pro_monthly', configured: true, credits: 200 })
    expect(avail[0]?.repeatable).toBeUndefined()
    expect(avail[1]).toMatchObject({
      id: 'pack_500',
      configured: true,
      grants_pro: false,
      repeatable: true,
      credits: 500,
    })

    // 2. Drive composed hooks end-to-end (signup -> subscription -> top-up -> partial refund -> extendAccountMe)
    const env = { DB: commerceDb, ENVIRONMENT: 'sandbox' }
    await composed.onAccountCreated!({
      env,
      db: commerceDb,
      accountId: 'acct_u1',
      email: 'u1@example.com',
      displayName: 'U1',
      avatarUrl: null,
    })
    await composed.onPaymentConfirmed!({
      env,
      db: commerceDb,
      provider: 'paddle',
      accountId: 'acct_u1',
      planId: 'pro_monthly',
      plan: plans[0]!,
      transactionId: 'txn_sub_1',
      subscriptionId: 'sub_1',
      amountCents: 1900,
      currency: 'USD',
      eventId: 'evt_sub_1',
      occurredAt: new Date(clock.now).toISOString(),
    })
    await composed.onPaymentConfirmed!({
      env,
      db: commerceDb,
      provider: 'paddle',
      accountId: 'acct_u1',
      planId: 'pack_500',
      plan: plans[1]!,
      transactionId: 'txn_pack_1',
      subscriptionId: null,
      amountCents: 1500,
      currency: 'USD',
      eventId: 'evt_pack_1',
      occurredAt: new Date(clock.now + 1000).toISOString(),
    })
    expect(customCalled).toBe(true)

    const meBeforeRefund = await composed.extendAccountMe!({
      accountId: 'acct_u1',
      pro: true,
      activePlan: 'pro_monthly',
      profile: null,
      orders: [],
      env,
      db: commerceDb,
      c: {},
    })
    expect(meBeforeRefund.custom_flag).toBe(true)
    expect((meBeforeRefund.credits as { available: number }).available).toBe(715)

    // Partial refund of 50% on pack_500 ($7.50 of $15.00 -> claws back 250 credits)
    await composed.onRefund!({
      env,
      db: commerceDb,
      provider: 'paddle',
      accountId: 'acct_u1',
      planId: 'pack_500',
      plan: plans[1]!,
      transactionId: 'txn_pack_1',
      subscriptionId: null,
      amountCents: 750,
      currency: 'USD',
      eventId: 'evt_refund_half',
      occurredAt: new Date(clock.now + 2000).toISOString(),
      partial: true,
      chargeback: false,
    })
    const meAfterRefund = await composed.extendAccountMe!({
      accountId: 'acct_u1',
      pro: true,
      activePlan: 'pro_monthly',
      profile: null,
      orders: [],
      env,
      db: commerceDb,
      c: {},
    })
    expect((meAfterRefund.credits as { available: number }).available).toBe(465)

    // 3. Verify billing-ui.ts allows authenticated Pro subscriber to purchase repeatable pack_500!
    const makeBtn = (plan: string, text: string): UiElement & { click(): Promise<void> } => {
      const listeners: Array<() => unknown> = []
      return {
        textContent: text,
        disabled: false,
        dataset: { checkoutPlan: plan },
        addEventListener(_t, fn) {
          listeners.push(() => fn({}))
        },
        async click() {
          for (const fn of listeners) await fn()
        },
      }
    }
    const proBtn = makeBtn('pro_monthly', 'Upgrade to Pro')
    const packBtn = makeBtn('pack_500', 'Buy 500 Credits')
    const messageEl: UiElement = { textContent: '', hidden: true, dataset: {} }
    const assignedUrls: string[] = []
    const checkoutBodies: unknown[] = []

    const fakeFetch: UiFetch = async (url, init) => {
      if (url === '/api/auth/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            authenticated: true,
            environment: 'production',
            paddle: true,
            pro: true,
            active_plan: 'pro_monthly',
            available_plans: avail,
          }),
        }
      }
      if (url === '/api/billing/checkout') {
        checkoutBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return {
          ok: true,
          status: 200,
          json: async () => ({ url: 'https://checkout.paddle.com/txn_pack_live' }),
        }
      }
      if (url === '/api/account/me') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            pro: true,
            active_plan: 'pro_monthly',
            profile: { email: 'u1@example.com' },
            orders: [],
            credits: { available: 465 },
          }),
        }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }

    const ctrl = mountBillingPage({
      document: {
        getElementById: (id) => (id === 'billing-message' ? messageEl : null),
        querySelectorAll: (sel) => (sel === '[data-checkout-plan]' ? [proBtn, packBtn] : []),
      },
      window: {
        location: {
          origin: 'https://app.example.com',
          assign: (u) => void assignedUrls.push(u),
        },
      },
      fetch: fakeFetch,
    })
    await ctrl.ready

    // Subscription button stays disabled ("Current Plan"), top-up pack stays ENABLED!
    expect(proBtn.disabled).toBe(true)
    expect(proBtn.textContent).toBe('Current Plan')
    expect(packBtn.disabled).toBe(false)
    expect(packBtn.textContent).toBe('Buy 500 Credits')

    // Clicking pack_500 initiates Paddle checkout instead of blocking with "already Pro"!
    await packBtn.click()
    expect(checkoutBodies).toEqual([{ plan: 'pack_500' }])
    expect(assignedUrls).toEqual(['https://checkout.paddle.com/txn_pack_live'])

    // 4. Verify mountAccountPage populates #account-credits-balance
    const creditsBalanceEl: UiElement = { textContent: '' }
    await mountAccountPage({
      document: {
        getElementById: (id) => (id === 'account-credits-balance' ? creditsBalanceEl : null),
        querySelectorAll: () => [],
      },
      window: { location: { origin: 'https://app.example.com', assign() {} } },
      fetch: fakeFetch,
    })
    expect(creditsBalanceEl.textContent).toBe('465')
  })
})
