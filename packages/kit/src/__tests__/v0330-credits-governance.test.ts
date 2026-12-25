import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { createNodeSqliteAdapter } from '../adapters.js'
import { CHECKOUT_CSP, createCheckoutCsp, STRIPE_CHECKOUT_CSP } from '../billing.js'
import type { CommerceDb, CommerceStatement, PlanDefinition } from '../commerce.js'
import {
  createCommerceCreditsHooks,
  createCreditsLedger,
  ensureIntroCreditsUnlock,
  InMemoryCreditsLedgerStore,
  SqlCreditsLedgerStore,
  type CreditsLedger,
} from '../credits.js'
import * as kit from '../index.js'

const DAY_MS = 24 * 60 * 60 * 1000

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

describe('v0.3.30 Credits Governance, Intro-Window Auto-Unlock, NOT NULL metadata_json & CF Beacon CSP', () => {
  it('exports ensureIntroCreditsUnlock from root @aisaaskit/kit', () => {
    expect(typeof kit.ensureIntroCreditsUnlock).toBe('function')
  })

  for (const backendName of ['memory', 'node:sqlite'] as const) {
    describe(`runMaintenance & ensureIntroCreditsUnlock (${backendName})`, () => {
      const makeLedger = async (clock: { now: number }): Promise<CreditsLedger> => {
        if (backendName === 'memory') {
          const ledger = createCreditsLedger(new InMemoryCreditsLedgerStore(), {
            now: () => clock.now,
          })
          await ledger.init()
          return ledger
        }
        const db = new DatabaseSync(':memory:')
        const ledger = createCreditsLedger(
          new SqlCreditsLedgerStore(createNodeSqliteAdapter(db)),
          { now: () => clock.now },
        )
        await ledger.init()
        return ledger
      }

      it('runMaintenance() reclaims expired reservations BEFORE expiring grants with rollover', async () => {
        const clock = { now: Date.UTC(2026, 11, 1, 0, 0, 0) }
        const ledger = await makeLedger(clock)

        await ledger.grant({
          grantId: 'sub_dec',
          accountId: 'acct_maint',
          amount: 100,
          source: 'subscription',
          planId: 'pro_monthly',
          ttlMs: 30 * DAY_MS,
          rolloverCap: 40,
        })

        // Hold 60 credits in an in-flight reservation that orphans and expires
        await ledger.reserve({
          operationId: 'op_orphan',
          accountId: 'acct_maint',
          feature: 'scan',
          amount: 60,
          ttlMs: 5 * 60 * 1000,
        })

        // Advance past BOTH reservation TTL and grant expiry
        clock.now += 31 * DAY_MS

        const summary = await ledger.runMaintenance({
          nowMs: clock.now,
          defaultRolloverCap: 25,
          rolloverTtlMs: 31 * DAY_MS,
        })

        expect(summary).toEqual({
          reclaimedReservations: 1,
          expiredGrants: 1,
          expiredCredits: 60,
          rolledOverGrants: 1,
          rolledOverCredits: 40,
        })

        const bal = await ledger.getBalance('acct_maint')
        expect(bal.available).toBe(40)
        expect(bal.reserved).toBe(0)
        expect(bal.activeGrants[0]?.source).toBe('rollover')
      })

      it('ensureIntroCreditsUnlock() unlocks delta after Day 14, is idempotent, and shares sourceRef for refund clawback', async () => {
        const clock = { now: Date.UTC(2026, 11, 1, 0, 0, 0) }
        const ledger = await makeLedger(clock)
        const firstPaidAtMs = clock.now
        const expiresAtMs = clock.now + 31 * DAY_MS

        // Day 0: grant 250 intro credits (out of 500 full credits)
        await ledger.grant({
          grantId: 'sub_1:2026-12',
          accountId: 'acct_intro',
          amount: 250,
          source: 'subscription',
          planId: 'pro_monthly',
          sourceRef: 'txn_sub_1',
          expiresAtMs,
          rolloverCap: 150,
        })

        // Day 10: still inside 14-day window -> no unlock
        const day10 = await ensureIntroCreditsUnlock(ledger, {
          accountId: 'acct_intro',
          subscriptionId: 'sub_1',
          periodKey: '2026-12',
          baseGrantId: 'sub_1:2026-12',
          introCredits: 250,
          fullCredits: 500,
          expiresAtMs,
          rolloverCap: 150,
          firstPaidAtMs,
          introWindowDays: 14,
          nowMs: firstPaidAtMs + 10 * DAY_MS,
        })
        expect(day10.unlocked).toBe(false)
        expect(day10.alreadyUnlocked).toBe(false)
        expect(day10.reason).toBe('within_intro_window')
        expect((await ledger.getBalance('acct_intro', firstPaidAtMs + 10 * DAY_MS)).available).toBe(250)

        // Day 14+: unlocks remaining 250 credits sharing sourceRef = 'txn_sub_1'
        const day15Ms = firstPaidAtMs + 15 * DAY_MS
        const day15 = await ensureIntroCreditsUnlock(ledger, {
          accountId: 'acct_intro',
          subscriptionId: 'sub_1',
          periodKey: '2026-12',
          baseGrantId: 'sub_1:2026-12',
          introCredits: 250,
          fullCredits: 500,
          expiresAtMs,
          rolloverCap: 150,
          firstPaidAtMs,
          introWindowDays: 14,
          nowMs: day15Ms,
        })
        expect(day15.unlocked).toBe(true)
        expect(day15.alreadyUnlocked).toBe(false)
        expect(day15.reason).toBe('unlocked')
        expect(day15.unlockGrantId).toBe('sub_1:2026-12:intro_unlock')
        expect(day15.deltaCredits).toBe(250)
        expect(day15.grant?.sourceRef).toBe('txn_sub_1')
        expect(day15.balanceAfter).toBe(500)

        // Replay is strictly idempotent
        const replay = await ensureIntroCreditsUnlock(ledger, {
          accountId: 'acct_intro',
          subscriptionId: 'sub_1',
          periodKey: '2026-12',
          baseGrantId: 'sub_1:2026-12',
          introCredits: 250,
          fullCredits: 500,
          expiresAtMs,
          rolloverCap: 150,
          firstPaidAtMs,
          introWindowDays: 14,
          nowMs: day15Ms + 1000,
        })
        expect(replay.unlocked).toBe(false)
        expect(replay.alreadyUnlocked).toBe(true)
        expect(replay.reason).toBe('already_unlocked')
        expect((await ledger.getBalance('acct_intro', day15Ms + 1000)).available).toBe(500)

        // Full refund clawback on sourceRef 'txn_sub_1' revokes BOTH base grant AND :intro_unlock!
        const clawback = await ledger.clawbackBySourceRef({
          eventId: 'evt_refund_both',
          accountId: 'acct_intro',
          sourceRef: 'txn_sub_1',
          reason: 'full_refund',
          nowMs: day15Ms + 2000,
        })
        expect(clawback.clawedBack).toBe(500)
        expect(clawback.balanceAfter).toBe(0)
        expect(clawback.affectedGrantIds).toHaveLength(2)
        expect(clawback.affectedGrantIds).toEqual(
          expect.arrayContaining(['sub_1:2026-12', 'sub_1:2026-12:intro_unlock']),
        )
      })

      it('ensureIntroCreditsUnlock() refuses unlock when base grant was revoked or period expired', async () => {
        const clock = { now: Date.UTC(2026, 11, 1, 0, 0, 0) }
        const ledger = await makeLedger(clock)
        const expiresAtMs = clock.now + 30 * DAY_MS

        await ledger.grant({
          grantId: 'sub_revoked:2026-12',
          accountId: 'acct_rev',
          amount: 250,
          source: 'subscription',
          sourceRef: 'txn_rev_1',
          expiresAtMs,
        })

        // Refunded on Day 3
        await ledger.clawbackBySourceRef({
          eventId: 'evt_rev_1',
          accountId: 'acct_rev',
          sourceRef: 'txn_rev_1',
          nowMs: clock.now + 3 * DAY_MS,
        })

        // Day 15: must NOT unlock a refunded grant
        const afterRevoke = await ensureIntroCreditsUnlock(ledger, {
          accountId: 'acct_rev',
          baseGrantId: 'sub_revoked:2026-12',
          introCredits: 250,
          fullCredits: 500,
          firstPaidAtMs: clock.now,
          introWindowDays: 14,
          nowMs: clock.now + 15 * DAY_MS,
        })
        expect(afterRevoke.unlocked).toBe(false)
        expect(afterRevoke.reason).toBe('base_grant_revoked')

        // Active grant whose cycle already expired before unlock check
        await ledger.grant({
          grantId: 'sub_expired:2026-12',
          accountId: 'acct_exp',
          amount: 250,
          source: 'subscription',
          sourceRef: 'txn_exp_1',
          expiresAtMs: clock.now + 20 * DAY_MS,
        })
        const afterPeriod = await ensureIntroCreditsUnlock(ledger, {
          accountId: 'acct_exp',
          baseGrantId: 'sub_expired:2026-12',
          introCredits: 250,
          fullCredits: 500,
          firstPaidAtMs: clock.now,
          introWindowDays: 14,
          nowMs: clock.now + 25 * DAY_MS,
        })
        expect(afterPeriod.unlocked).toBe(false)
        expect(afterPeriod.reason).toBe('period_expired')
      })
    })
  }

  it('createCommerceCreditsHooks honors PlanDefinition introCredits/introWindowDays and auto-unlocks via extendAccountMe', async () => {
    const sqlite = new DatabaseSync(':memory:')
    const commerceDb = createSqliteCommerceDb(sqlite)
    const clock = { now: Date.UTC(2026, 11, 1, 0, 0, 0) }
    const env = { DB: commerceDb, ENVIRONMENT: 'sandbox' }

    const proPlan: PlanDefinition = {
      id: 'pro_monthly',
      label: 'Pro Monthly',
      mode: 'subscription',
      interval: 'month',
      amountCents: 1900,
      credits: 500,
      introCredits: 250,
      introWindowDays: 14,
      rolloverCap: 100,
    }

    const hooks = createCommerceCreditsHooks({ now: () => clock.now })

    // Day 0: First subscription payment is capped at introCredits = 250
    await hooks.onPaymentConfirmed!({
      env,
      db: commerceDb,
      provider: 'paddle',
      accountId: 'acct_hook_intro',
      planId: 'pro_monthly',
      plan: proPlan,
      transactionId: 'txn_first',
      subscriptionId: 'sub_hook_1',
      amountCents: 1900,
      currency: 'USD',
      eventId: 'evt_first',
      occurredAt: new Date(clock.now).toISOString(),
    })

    // Day 5: extendAccountMe still shows 250
    clock.now += 5 * DAY_MS
    const meDay5 = await hooks.extendAccountMe!({
      accountId: 'acct_hook_intro',
      pro: true,
      activePlan: 'pro_monthly',
      profile: null,
      orders: [],
      env,
      db: commerceDb,
      c: {},
    })
    expect((meDay5.credits as { available: number }).available).toBe(250)

    // User consumes all 250 intro credits on Day 7
    const ledger = createCreditsLedger(commerceDb, { now: () => clock.now })
    await ledger.reserve({
      operationId: 'op_spend_all_intro',
      accountId: 'acct_hook_intro',
      feature: 'audit',
      amount: 250,
    })
    await ledger.commit('op_spend_all_intro')
    expect((await ledger.getBalance('acct_hook_intro')).available).toBe(0)

    // Day 15: extendAccountMe automatically unlocks the remaining 250 credits!
    clock.now += 10 * DAY_MS
    const meDay15 = await hooks.extendAccountMe!({
      accountId: 'acct_hook_intro',
      pro: true,
      activePlan: 'pro_monthly',
      profile: null,
      orders: [],
      env,
      db: commerceDb,
      c: {},
    })
    expect((meDay15.credits as { available: number }).available).toBe(250)

    // Month 2 renewal grants full 500 credits immediately (not re-capped to 250)
    clock.now += 17 * DAY_MS
    await hooks.onPaymentConfirmed!({
      env,
      db: commerceDb,
      provider: 'paddle',
      accountId: 'acct_hook_intro',
      planId: 'pro_monthly',
      plan: proPlan,
      transactionId: 'txn_month2',
      subscriptionId: 'sub_hook_1',
      amountCents: 1900,
      currency: 'USD',
      eventId: 'evt_month2',
      occurredAt: new Date(clock.now).toISOString(),
    })
    expect((await ledger.getBalance('acct_hook_intro')).available).toBe(500)
  })

  it('P0 regression: grant() and onAccountCreated welcomeCredits succeed when metadata_json is TEXT NOT NULL DEFAULT \'{}\'', async () => {
    const db = new DatabaseSync(':memory:')
    // Downstream app schema (e.g. RankCraft 0006_credits_and_platform.sql) with NOT NULL metadata_json
    db.exec(`
      CREATE TABLE aisaas_credit_grants (
        grant_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        source TEXT NOT NULL,
        plan_id TEXT,
        source_ref TEXT,
        initial_amount INTEGER NOT NULL,
        remaining_amount INTEGER NOT NULL,
        reserved_amount INTEGER NOT NULL DEFAULT 0,
        rollover_cap INTEGER,
        expires_at_ms BIGINT,
        revoked_at_ms BIGINT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at_ms BIGINT NOT NULL
      );
      CREATE TABLE aisaas_credit_reservations (
        operation_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        feature TEXT NOT NULL,
        amount INTEGER NOT NULL,
        settled_amount INTEGER,
        status TEXT NOT NULL,
        allocations_json TEXT NOT NULL,
        reason TEXT,
        created_at_ms BIGINT NOT NULL,
        expires_at_ms BIGINT NOT NULL,
        updated_at_ms BIGINT NOT NULL
      );
      CREATE TABLE aisaas_credit_ledger (
        entry_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        grant_id TEXT,
        operation_id TEXT,
        entry_type TEXT NOT NULL,
        delta INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        feature TEXT,
        model_id TEXT,
        cost_usd REAL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at_ms BIGINT NOT NULL
      );
    `)

    // 1. Direct grant() with omitted metadata must NOT fail NOT NULL constraint under INSERT OR IGNORE
    const ledger = createCreditsLedger(new SqlCreditsLedgerStore(createNodeSqliteAdapter(db)))
    const directRes = await ledger.grant({
      grantId: 'direct_no_meta',
      accountId: 'acct_notnull_1',
      amount: 100,
      source: 'promo',
    })
    expect(directRes.granted).toBe(true)
    expect(directRes.balanceAfter).toBe(100)
    const rawRow = db
      .prepare('SELECT metadata_json FROM aisaas_credit_grants WHERE grant_id = ?')
      .get('direct_no_meta') as { metadata_json: string } | undefined
    expect(rawRow?.metadata_json).toBe('{}')

    // 2. createCommerceCreditsHooks({ welcomeCredits: 25 }).onAccountCreated() succeeds cleanly
    const commerceDb = createSqliteCommerceDb(db)
    const hooks = createCommerceCreditsHooks({ welcomeCredits: 25 })
    await hooks.onAccountCreated!({
      env: { DB: commerceDb, ENVIRONMENT: 'production' },
      db: commerceDb,
      accountId: 'acct_welcome_notnull',
      email: 'user@example.com',
      displayName: 'User',
      avatarUrl: null,
    })

    const bal = await ledger.getBalance('acct_welcome_notnull')
    expect(bal.available).toBe(25)
    expect(bal.activeGrants[0]?.grantId).toBe('welcome:acct_welcome_notnull')
    expect(bal.activeGrants[0]?.metadata).toEqual({ source: 'welcome' })
  })

  it('allows Cloudflare Web Analytics beacon in CHECKOUT_CSP, STRIPE_CHECKOUT_CSP, and createCheckoutCsp()', () => {
    for (const csp of [
      CHECKOUT_CSP,
      STRIPE_CHECKOUT_CSP,
      createCheckoutCsp(['paddle']),
      createCheckoutCsp(['stripe']),
      createCheckoutCsp(['paddle', 'stripe']),
    ]) {
      expect(csp).toMatch(/script-src [^;]*https:\/\/static\.cloudflareinsights\.com/)
      expect(csp).toMatch(/connect-src [^;]*https:\/\/cloudflareinsights\.com/)
      expect(csp).toMatch(/img-src [^;]*https:\/\/\*\.googleusercontent\.com/)
    }
  })
})
