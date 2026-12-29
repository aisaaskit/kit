import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AisaasError, compileTrackingArtifacts, defineTracking, type FirstPartyEvent } from '@aisaaskit/core'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from '../adapters.js'
import {
  DEFAULT_VENDOR_LEAK_TOKENS,
  checkOutputGuardrail,
  withOutputGuardrail,
} from '../ai.js'
import {
  createDashboardEventForwarder,
  createServerConversionRecorder,
  extractVisitorIdFromHeaders,
  recordServerConversion,
} from '../analytics.js'
import type { Actor } from '../auth.js'
import {
  BillingWebhookProcessor,
  type BillingWebhookEvent,
  type BillingWebhookProcessResult,
} from '../billing.js'
import {
  ENTITLEMENT_PASSES_SQL_SCHEMA,
  EntitlementEngine,
  InMemoryEntitlementPassStore,
  InMemoryWelcomeUnlockStore,
  SqlEntitlementPassStore,
  SqlWelcomeUnlockStore,
  buildEntitlementPassSchemaStatements,
  consumeWelcomeUnlock,
  defineEntitlements,
  grantWelcomeUnlock,
} from '../entitlements.js'
import {
  buildPresetToolUrl,
  buildZeroClsFontCss,
  validateHreflangReciprocity,
} from '../seo.js'
import { InMemoryAtomicQuotaStore, QuotaLedger } from '../usage.js'

interface NodeSqliteStatement {
  run(...params: unknown[]): { changes: number | bigint }
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): Record<string, unknown>[]
}

interface NodeSqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): NodeSqliteStatement
  close(): void
}

async function createMockD1OverSqlite(): Promise<{
  d1: D1DatabaseLike
  db: NodeSqliteDatabase
  close: () => void
}> {
  const modName = 'node:sqlite'
  const mod = (await import(modName)) as {
    DatabaseSync: new (path: string) => NodeSqliteDatabase
  }
  const db = new mod.DatabaseSync(':memory:')

  const makeStmt = (query: string, bound: unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return makeStmt(query, values)
    },
    async all<T = Record<string, unknown>>() {
      const results = db.prepare(query).all(...bound) as T[]
      return { results }
    },
    async first<T = Record<string, unknown>>() {
      const row = db.prepare(query).get(...bound) as T | undefined
      return row ?? null
    },
    async run() {
      const res = db.prepare(query).run(...bound)
      return { success: true, meta: { changes: Number(res.changes) } }
    },
  })

  const d1: D1DatabaseLike = {
    prepare: (query: string) => makeStmt(query),
    async exec(query: string) {
      db.exec(query)
    },
  }

  return { d1, db, close: () => db.close() }
}

describe('v0.4.0 @aisaaskit/kit growth, billing, guardrail & SEO primitives', () => {
  describe('1. Time-Boxed One-Time Pass (entitlements.ts)', () => {
    it('builds valid DDL statements for sqlite, postgres, and mysql and rejects invalid prefixes', () => {
      const sqliteStmts = buildEntitlementPassSchemaStatements()
      expect(sqliteStmts).toHaveLength(3)
      expect(sqliteStmts[0]).toContain('CREATE TABLE IF NOT EXISTS aisaas_entitlement_passes')
      expect(sqliteStmts[1]).toContain('CREATE INDEX IF NOT EXISTS idx_aisaas_entitlement_passes_subject')
      expect(sqliteStmts[2]).toContain('CREATE TABLE IF NOT EXISTS aisaas_welcome_unlocks')
      expect(ENTITLEMENT_PASSES_SQL_SCHEMA).toContain('aisaas_entitlement_passes')
      expect(ENTITLEMENT_PASSES_SQL_SCHEMA).toContain('aisaas_welcome_unlocks')

      const pgStmts = buildEntitlementPassSchemaStatements('custom_', 'postgres')
      expect(pgStmts).toHaveLength(3)
      expect(pgStmts[0]).toContain('CREATE TABLE IF NOT EXISTS custom_entitlement_passes')

      const mysqlStmts = buildEntitlementPassSchemaStatements('app_', 'mysql')
      expect(mysqlStmts).toHaveLength(2)
      expect(mysqlStmts[0]).toContain('VARCHAR(255)')
      expect(mysqlStmts[0]).toContain('INDEX idx_app_entitlement_passes_subject')

      expect(() => buildEntitlementPassSchemaStatements('bad-prefix!')).toThrow(AisaasError)
    })

    it('grants, filters by expiry, sorts, and revokes passes in InMemoryEntitlementPassStore', async () => {
      let nowMs = 1_700_000_000_000
      const store = new InMemoryEntitlementPassStore({ now: () => nowMs })

      const pass7d = await store.grantPass({
        passId: 'pass_launch_7d',
        subjectKey: 'user:u1',
        plan: 'pro',
        durationMs: 7 * 24 * 60 * 60 * 1000,
        sourceOrderId: 'ord_1',
        metadata: { tier: 'launch_pass' },
      })
      expect(pass7d.passId).toBe('pass_launch_7d')
      expect(pass7d.expiresAtMs).toBe(nowMs + 7 * 24 * 60 * 60 * 1000)

      // Idempotent duplicate passId returns existing pass without overwriting
      const duplicate = await store.grantPass({
        passId: 'pass_launch_7d',
        subjectKey: 'user:u1',
        plan: 'enterprise',
        durationMs: 1000,
      })
      expect(duplicate.plan).toBe('pro')

      // Second longer pass for same user and separate pass for another user
      const pass14d = await store.grantPass({
        passId: 'pass_14d',
        subjectKey: 'user:u1',
        plan: 'team',
        durationMs: 14 * 24 * 60 * 60 * 1000,
        features: ['export_pdf', 'deep_scan'],
      })
      await store.grantPass({
        passId: 'pass_other',
        subjectKey: 'user:u2',
        plan: 'pro',
        durationMs: 30 * 24 * 60 * 60 * 1000,
      })

      // Active passes sorted by expiresAtMs DESC and isolated by subjectKey
      const activeU1 = await store.getActivePasses('user:u1', nowMs)
      expect(activeU1.map((p) => p.passId)).toEqual(['pass_14d', 'pass_launch_7d'])

      // Advance time past 7d pass expiry (exact boundary expiresAtMs === nowMs is expired)
      nowMs = pass7d.expiresAtMs
      const after7d = await store.getActivePasses('user:u1', nowMs)
      expect(after7d.map((p) => p.passId)).toEqual(['pass_14d'])

      // Revoke remaining pass -> returns true once, false on second call
      expect(await store.revokePass(pass14d.passId, nowMs)).toBe(true)
      expect(await store.revokePass(pass14d.passId, nowMs)).toBe(false)
      expect(await store.revokePass('nonexistent', nowMs)).toBe(false)
      expect(await store.getActivePasses('user:u1', nowMs)).toEqual([])
    })

    it('persists, filters, and revokes passes in SqlEntitlementPassStore backed by real SQLite', async () => {
      const { d1, close } = await createMockD1OverSqlite()
      try {
        const adapter = createCloudflareD1Adapter(d1)
        for (const stmt of buildEntitlementPassSchemaStatements('aisaas_', 'sqlite')) {
          await adapter.run(stmt)
        }

        const baseNow = 1_750_000_000_000
        const sqlStore = new SqlEntitlementPassStore(adapter, { now: () => baseNow })

        const granted = await sqlStore.grantPass({
          passId: 'sql_pass_1',
          subjectKey: 'user:sql_u1',
          plan: 'pro',
          durationMs: 7 * 24 * 60 * 60 * 1000,
          features: ['deep_audit', 'export_pdf'],
          sourceOrderId: 'txn_01',
          metadata: { campaign: 'launch_week' },
        })
        expect(granted.features).toEqual(['deep_audit', 'export_pdf'])
        expect(granted.metadata).toEqual({ campaign: 'launch_week' })
        expect(granted.sourceOrderId).toBe('txn_01')

        // Idempotent repeat insert keeps original pass
        const repeated = await sqlStore.grantPass({
          passId: 'sql_pass_1',
          subjectKey: 'user:sql_u1',
          plan: 'enterprise',
          durationMs: 1000,
        })
        expect(repeated.plan).toBe('pro')

        const activeBeforeExpiry = await sqlStore.getActivePasses('user:sql_u1', baseNow + 1000)
        expect(activeBeforeExpiry).toHaveLength(1)
        expect(activeBeforeExpiry[0]?.passId).toBe('sql_pass_1')

        // Expired at boundary
        const atExpiry = await sqlStore.getActivePasses('user:sql_u1', granted.expiresAtMs)
        expect(atExpiry).toHaveLength(0)

        // Revoke active pass
        expect(await sqlStore.revokePass('sql_pass_1', baseNow + 2000)).toBe(true)
        expect(await sqlStore.revokePass('sql_pass_1', baseNow + 3000)).toBe(false)
        expect(await sqlStore.getActivePasses('user:sql_u1', baseNow + 1000)).toHaveLength(0)
      } finally {
        close()
      }
    })

    it('unions an active one-time pass with a free subscription plan inside EntitlementEngine', async () => {
      let nowMs = 1_760_000_000_000
      const plans = defineEntitlements({
        free: {
          basicScan: { enabled: true, quota: 3 },
          proExport: { enabled: false, quota: 0 },
          teamAudit: { enabled: false, quota: 0 },
        },
        pro: {
          basicScan: { enabled: true, quota: 100 },
          proExport: { enabled: true, quota: 50 },
          teamAudit: { enabled: false, quota: 0 },
        },
      })

      const ledger = new QuotaLedger(new InMemoryAtomicQuotaStore())
      const passStore = new InMemoryEntitlementPassStore({ now: () => nowMs })
      const engine = new EntitlementEngine(plans, ledger, undefined, undefined, {
        passStore,
        now: () => nowMs,
      })

      const freeActor: Actor = {
        kind: 'user',
        key: 'user:free_user_1',
        userId: 'free_user_1',
        visitorId: 'v_free_1',
        plan: 'free',
        ipPrefix: '198.51.100.1',
      }

      // Without pass: free actor is blocked from proExport
      await expect(
        engine.require({ actor: freeActor, feature: 'proExport', operationId: 'op-blocked-1' }),
      ).rejects.toThrow(AisaasError)

      // Grant feature-scoped 7-day Pro Launch Pass for proExport only
      const pass = await passStore.grantPass({
        passId: 'pass_pro_export',
        subjectKey: freeActor.key,
        plan: 'pro',
        features: ['proExport'],
        durationMs: 7 * 24 * 60 * 60 * 1000,
      })

      // Feature in pass allowlist upgrades effectivePlan to 'pro'
      const lease = await engine.require({
        actor: freeActor,
        feature: 'proExport',
        operationId: 'op-upgraded-1',
      })
      expect(lease.effectivePlan).toBe('pro')
      expect(lease.activePass?.passId).toBe(pass.passId)
      await lease.settle()

      // Feature NOT in pass allowlist stays on base 'free' quota (3)
      const basicResolved = await engine.resolveEffectiveFeaturePolicy(freeActor, 'basicScan', nowMs)
      expect(basicResolved.effectivePlan).toBe('free')
      expect(basicResolved.policy.quota).toBe(3)
      expect(basicResolved.activePass).toBeUndefined()

      // After pass expires, free actor reverts to 'free' and proExport is forbidden again
      nowMs = pass.expiresAtMs + 1
      await expect(
        engine.require({ actor: freeActor, feature: 'proExport', operationId: 'op-expired-1' }),
      ).rejects.toThrow(AisaasError)
    })
  })

  describe('2. Welcome Unlock (entitlements.ts)', () => {
    it('enforces idempotent 1-time grant & atomic consume per subjectKey + feature in memory', async () => {
      const store = new InMemoryWelcomeUnlockStore()

      // Explicit grant is idempotent
      const g1 = await grantWelcomeUnlock(store, {
        subjectKey: 'user:new_1',
        feature: 'full_report_unlock',
        nowMs: 1_000,
        metadata: { source: 'signup_banner' },
      })
      expect(g1.granted).toBe(true)
      expect(g1.alreadyGranted).toBe(false)
      expect(g1.record.consumedAtMs).toBeNull()

      const g2 = await grantWelcomeUnlock(store, {
        subjectKey: 'user:new_1',
        feature: 'full_report_unlock',
        nowMs: 2_000,
      })
      expect(g2.granted).toBe(false)
      expect(g2.alreadyGranted).toBe(true)

      // First consume succeeds; concurrent / repeat consume never double-consumes
      const [c1, c2, c3] = await Promise.all([
        consumeWelcomeUnlock(store, {
          subjectKey: 'user:new_1',
          feature: 'full_report_unlock',
          resourceKey: 'scan_abc',
          nowMs: 3_000,
        }),
        consumeWelcomeUnlock(store, {
          subjectKey: 'user:new_1',
          feature: 'full_report_unlock',
          resourceKey: 'scan_def',
          nowMs: 3_001,
        }),
        consumeWelcomeUnlock(store, {
          subjectKey: 'user:new_1',
          feature: 'full_report_unlock',
          resourceKey: 'scan_ghi',
          nowMs: 3_002,
        }),
      ])

      const unlockedCount = [c1, c2, c3].filter((r) => r.unlocked).length
      const alreadyConsumedCount = [c1, c2, c3].filter((r) => r.alreadyConsumed).length
      expect(unlockedCount).toBe(1)
      expect(alreadyConsumedCount).toBe(2)

      // Re-calling grantWelcomeUnlock after consumption NEVER re-grants
      const gAfter = await grantWelcomeUnlock(store, {
        subjectKey: 'user:new_1',
        feature: 'full_report_unlock',
        nowMs: 4_000,
      })
      expect(gAfter.granted).toBe(false)
      expect(gAfter.record.consumedAtMs).not.toBeNull()

      // Different feature for same user still gets its own 1-time unlock via default autoGrant: true
      const otherFeature = await consumeWelcomeUnlock(store, {
        subjectKey: 'user:new_1',
        feature: 'pdf_export_unlock',
        resourceKey: 'doc_1',
        nowMs: 5_000,
      })
      expect(otherFeature.unlocked).toBe(true)
      expect(otherFeature.record?.resourceKey).toBe('doc_1')

      // autoGrant: false requires prior grantWelcomeUnlock
      const noPreGrant = await consumeWelcomeUnlock(store, {
        subjectKey: 'user:new_2',
        feature: 'full_report_unlock',
        autoGrant: false,
        nowMs: 6_000,
      })
      expect(noPreGrant).toEqual({ unlocked: false, alreadyConsumed: false, record: null })
    })

    it('enforces idempotent 1-time welcome unlock in SqlWelcomeUnlockStore backed by real SQLite', async () => {
      const { d1, close } = await createMockD1OverSqlite()
      try {
        const adapter = createCloudflareD1Adapter(d1)
        for (const stmt of buildEntitlementPassSchemaStatements('aisaas_', 'sqlite')) {
          await adapter.run(stmt)
        }
        const sqlStore = new SqlWelcomeUnlockStore(adapter)

        const first = await consumeWelcomeUnlock(sqlStore, {
          subjectKey: 'user:sql_welcome',
          feature: 'deep_report',
          resourceKey: 'report_101',
          nowMs: 10_000,
        })
        expect(first.unlocked).toBe(true)
        expect(first.alreadyConsumed).toBe(false)
        expect(first.record?.resourceKey).toBe('report_101')
        expect(first.record?.consumedAtMs).toBe(10_000)

        const second = await consumeWelcomeUnlock(sqlStore, {
          subjectKey: 'user:sql_welcome',
          feature: 'deep_report',
          resourceKey: 'report_102',
          nowMs: 11_000,
        })
        expect(second.unlocked).toBe(false)
        expect(second.alreadyConsumed).toBe(true)
        expect(second.record?.resourceKey).toBe('report_101')
      } finally {
        close()
      }
    })
  })

  describe('3. Billing Webhook ctx.waitUntil & onAfterCommit (billing.ts)', () => {
    const makeWebhookEvent = (eventId: string, entityId = 'sub_1'): BillingWebhookEvent => ({
      project_id: 'demo-app',
      env: 'production',
      provider: 'paddle',
      event_id: eventId,
      event_type: 'transaction.completed',
      entity_id: entityId,
      occurred_at: '2026-12-24T00:00:00.000Z',
      order_id: `ord_${eventId}`,
      benefit_key: `benefit_${eventId}`,
      payload: { total: 1900 },
    })

    it('schedules constructor and per-call onAfterCommit hooks via ctx.waitUntil when ctx is provided', async () => {
      const scheduled: Promise<unknown>[] = []
      const calls: string[] = []
      let releaseHook!: () => void
      const gate = new Promise<void>((r) => {
        releaseHook = r
      })

      const processor = new BillingWebhookProcessor({
        onAfterCommit: async (ev, res) => {
          calls.push(`default:start:${ev.event_id}:${res.status}`)
          await gate
          calls.push(`default:end:${ev.event_id}`)
        },
      })

      const res = await processor.processEvent(
        makeWebhookEvent('evt_waituntil_1'),
        async () => ({ status: 'active' }),
        {
          ctx: {
            waitUntil(p) {
              scheduled.push(p)
            },
          },
          onAfterCommit: async (ev, r: BillingWebhookProcessResult) => {
            calls.push(`perCall:${ev.event_id}:${r.applied}`)
          },
        },
      )

      expect(res.status).toBe('applied')
      expect(res.applied).toBe(true)
      expect(scheduled).toHaveLength(1)
      // Returned before slow hook finished
      expect(calls).toEqual(['default:start:evt_waituntil_1:applied'])

      releaseHook()
      await Promise.all(scheduled)
      expect(calls).toEqual([
        'default:start:evt_waituntil_1:applied',
        'default:end:evt_waituntil_1',
        'perCall:evt_waituntil_1:true',
      ])

      // Duplicate event does NOT re-trigger onAfterCommit or waitUntil
      const dupRes = await processor.processEvent(
        makeWebhookEvent('evt_waituntil_1'),
        async () => ({ status: 'active' }),
        {
          ctx: {
            waitUntil(p) {
              scheduled.push(p)
            },
          },
        },
      )
      expect(dupRes.status).toBe('duplicate')
      expect(scheduled).toHaveLength(1)
    })

    it('awaits onAfterCommit cleanly without ctx and isolates hook failures via onAfterCommitError', async () => {
      const hookOrder: string[] = []
      const errors: string[] = []

      const processor = new BillingWebhookProcessor({
        onAfterCommit: async () => {
          hookOrder.push('default-failing')
          throw new Error('dashboard telemetry unreachable')
        },
        onAfterCommitError: (err, ev) => {
          errors.push(`${ev.event_id}:${err instanceof Error ? err.message : String(err)}`)
        },
      })

      const res = await processor.processEvent(
        makeWebhookEvent('evt_no_ctx_1', 'sub_2'),
        async () => ({ status: 'active' }),
        {
          onAfterCommit: async () => {
            hookOrder.push('per-call-ok')
          },
        },
      )

      expect(res.status).toBe('applied')
      expect(hookOrder).toEqual(['default-failing', 'per-call-ok'])
      expect(errors).toEqual(['evt_no_ctx_1:dashboard telemetry unreachable'])
    })
  })

  describe('4. AI Output Guardrail (ai.ts)', () => {
    it('blocks bannedPatterns and unprompted LLM vendor leaks while permitting tokens present in sourceText and respecting exemptFootnotes', () => {
      expect(DEFAULT_VENDOR_LEAK_TOKENS).toContain('openai')
      expect(DEFAULT_VENDOR_LEAK_TOKENS).toContain('claude')
      expect(DEFAULT_VENDOR_LEAK_TOKENS).toContain('glm')

      // 1. Unprompted vendor leaks (including model-versioned suffixes)
      const leakCheck = checkOutputGuardrail(
        'As an AI built by OpenAI using GPT-4o and GLM-4, here is your analysis.',
        {
          blockVendorLeak: true,
          sourceText: 'Analyze this skincare product page for DTC compliance.',
        },
      )
      expect(leakCheck.passed).toBe(false)
      expect(leakCheck.violations.filter((v) => v.kind === 'vendor_leak').map((v) => v.token)).toEqual(
        expect.arrayContaining(['openai', 'gpt', 'glm']),
      )

      // 2. Vendor tokens already in sourceText are allowed, while unprompted others are still blocked
      const partialAllow = checkOutputGuardrail(
        'Your article mentions Claude workflows, which compare well to Gemini benchmarks.',
        {
          blockVendorLeak: true,
          sourceText: 'Compare Claude prompt caching for enterprise teams.',
        },
      )
      expect(partialAllow.passed).toBe(false)
      expect(partialAllow.violations).toHaveLength(1)
      expect(partialAllow.violations[0]).toMatchObject({
        kind: 'vendor_leak',
        token: 'gemini',
      })

      const fullAllow = checkOutputGuardrail('Your article compares Claude prompt caching.', {
        blockVendorLeak: true,
        sourceText: 'Compare Claude prompt caching for enterprise teams.',
      })
      expect(fullAllow.passed).toBe(true)

      // 3. Exempt footnotes strip disclaimer text before running bannedPatterns
      const disclaimerRe = /\*These statements have not been evaluated by the FDA\.[^*]*\*/gi
      const compliantWithFootnote =
        'Supports healthy sleep cycles.\n*These statements have not been evaluated by the FDA. Not intended to cure or treat disease.*'
      const exemptRes = checkOutputGuardrail(compliantWithFootnote, {
        bannedPatterns: [/\bcure\b/i, /\btreat disease\b/i],
        exemptFootnotes: [disclaimerRe],
      })
      expect(exemptRes.passed).toBe(true)
      expect(exemptRes.exemptedSegments).toHaveLength(1)

      // Claim outside the exempted footnote is still caught
      const nonExemptRes = checkOutputGuardrail(
        'This supplement will cure insomnia fast.\n*These statements have not been evaluated by the FDA.*',
        {
          bannedPatterns: [/\bcure\b/i],
          exemptFootnotes: [disclaimerRe],
        },
      )
      expect(nonExemptRes.passed).toBe(false)
      expect(nonExemptRes.violations[0]).toMatchObject({
        kind: 'banned_pattern',
        matchedText: 'cure',
      })
    })

    it('wraps structured outputs in withOutputGuardrail and invokes deterministic fallback on violation', async () => {
      interface ScanSummary {
        headline: string
        notes: string[]
      }

      const cleanOutcome = await withOutputGuardrail<ScanSummary>(
        async () => ({
          headline: 'Clear compliance summary',
          notes: ['No banned claims found'],
        }),
        {
          bannedPatterns: [/\bguarantees? cure\b/i],
          blockVendorLeak: true,
          fallback: () => ({ headline: 'Fallback', notes: [] }),
        },
      )
      expect(cleanOutcome.passed).toBe(true)
      expect(cleanOutcome.rewritten).toBe(false)
      expect(cleanOutcome.output.headline).toBe('Clear compliance summary')

      const fallbackFn = vi.fn(
        async (violation: { violations: Array<{ kind: string }> }): Promise<ScanSummary> => ({
          headline: 'Sanitized compliance summary',
          notes: [`Rewritten after ${violation.violations.length} violation(s)`],
        }),
      )

      const violatedOutcome = await withOutputGuardrail<ScanSummary>(
        async () => ({
          headline: 'Powered by Anthropic Claude',
          notes: ['This formula guarantees cure in 3 days'],
        }),
        {
          bannedPatterns: [/\bguarantees? cure\b/i],
          blockVendorLeak: true,
          fallback: fallbackFn,
        },
      )
      expect(violatedOutcome.passed).toBe(false)
      expect(violatedOutcome.rewritten).toBe(true)
      expect(violatedOutcome.violations.length).toBeGreaterThanOrEqual(2)
      expect(fallbackFn).toHaveBeenCalledTimes(1)
      expect(violatedOutcome.output).toEqual({
        headline: 'Sanitized compliance summary',
        notes: [`Rewritten after ${violatedOutcome.violations.length} violation(s)`],
      })
    })
  })

  describe('5. Server Conversion Fallback (analytics.ts)', () => {
    it('extracts X-Visitor-Id / cookie, detects QA markers, deduplicates via idempotencyKey, and dispatches via ctx.waitUntil', async () => {
      expect(
        extractVisitorIdFromHeaders({ 'X-Visitor-Id': 'ext_abc123' }, 'fallback_actor'),
      ).toBe('ext_abc123')
      expect(
        extractVisitorIdFromHeaders({ Cookie: 'theme=dark; aisaas_vid=v_cookie_99' }, 'fallback_actor'),
      ).toBe('v_cookie_99')
      expect(extractVisitorIdFromHeaders({}, 'fallback_actor')).toBe('fallback_actor')

      const sinkEvents: FirstPartyEvent[] = []
      const forwardedBatches: FirstPartyEvent[][] = []
      const waitUntilPromises: Promise<unknown>[] = []

      const forwarder = createDashboardEventForwarder({
        baseUrl: 'https://dashboard.example.test',
        projectId: 'anglecue',
        env: 'production',
        token: 'tok_test',
        fetchImpl: vi.fn(async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
          forwardedBatches.push(parsed.events)
          return new Response(
            JSON.stringify({
              accepted: parsed.events.map((e) => e.event_id),
              duplicates: [],
              rejected: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }),
      })

      const recorder = createServerConversionRecorder({
        projectId: 'anglecue',
        env: 'production',
        sink: async (ev) => {
          sinkEvents.push(ev)
        },
        forwarder,
      })

      // 1. Human request from Chrome extension with X-Visitor-Id + ctx.waitUntil + idempotencyKey
      const extReq = new Request('https://anglecue.app/api/analyze', {
        method: 'POST',
        headers: { 'X-Visitor-Id': 'ext_vid_777' },
      })
      const firstRes = await recorder({
        eventName: 'analysis_completed',
        actorKey: 'user:u_ext',
        request: extReq,
        idempotencyKey: 'job_001',
        props: { source: 'chrome_extension' },
        ctx: {
          waitUntil(p) {
            waitUntilPromises.push(p)
          },
        },
      })

      expect(firstRes.ok).toBe(true)
      expect(firstRes.deduplicated).toBe(false)
      expect(firstRes.visitorId).toBe('ext_vid_777')
      expect(firstRes.classification.is_internal).toBe(false)
      expect(firstRes.event?.traffic).toBe('human')
      expect(waitUntilPromises).toHaveLength(1)

      await Promise.all(waitUntilPromises)
      expect(sinkEvents).toHaveLength(1)
      expect(forwardedBatches).toHaveLength(1)
      expect(forwardedBatches[0]?.[0]?.visitor_id).toBe('ext_vid_777')

      // 2. Duplicate idempotencyKey is short-circuited with zero additional sink/forwarder dispatches
      const dupRes = await recorder({
        eventName: 'analysis_completed',
        actorKey: 'user:u_ext',
        request: extReq,
        idempotencyKey: 'job_001',
        ctx: {
          waitUntil(p) {
            waitUntilPromises.push(p)
          },
        },
      })
      expect(dupRes.ok).toBe(true)
      expect(dupRes.deduplicated).toBe(true)
      expect(waitUntilPromises).toHaveLength(1)
      expect(sinkEvents).toHaveLength(1)

      // 3. QA detection via X-AISaaS-QA header
      const qaHeaderRes = await recordServerConversion({
        projectId: 'anglecue',
        env: 'production',
        eventName: 'analysis_completed',
        actorKey: 'user:qa_tester',
        request: new Request('https://anglecue.app/api/analyze', {
          headers: { 'X-Visitor-Id': 'v_normal_looking', 'X-AISaaS-QA': '1' },
        }),
        dedupStore: new Set<string>(),
      })
      expect(qaHeaderRes.ok).toBe(true)
      expect(qaHeaderRes.classification.is_internal).toBe(true)
      expect(qaHeaderRes.event?.is_internal).toBe(true)
      expect(qaHeaderRes.event?.traffic).toBe('internal')

      // 4. QA detection via ?utm_source=qa query parameter + whitelist validation
      const tracking = defineTracking({
        events: {
          scan_completed: {
            source: 'server',
            passive: false,
            properties: z.object({ score: z.number() }),
            destinations: ['first_party'],
          },
        },
      })
      const artifacts = compileTrackingArtifacts(tracking)
      const qaQueryRes = await recordServerConversion({
        projectId: 'dtcshield',
        env: 'sandbox',
        eventName: 'scan_completed',
        actorKey: 'user:qa_2',
        url: 'https://dtcshield.com/api/scan?utm_source=qa',
        props: { score: 92 },
        whitelist: artifacts.serverWhitelist,
        dedupStore: new Set<string>(),
      })
      expect(qaQueryRes.ok).toBe(true)
      expect(qaQueryRes.classification.is_internal).toBe(true)
      expect(qaQueryRes.event?.utm_source).toBe('qa')
      expect(qaQueryRes.event?.traffic).toBe('internal')
    })

    it('P0-05: retries safely after 503/HTML/timeout without premature dedup on both sync and waitUntil paths while coalescing concurrent calls and keeping local sink at 1 write', async () => {
      // 1. Sync path with maxRetries: 0 -> 1st attempt 503, 2nd attempt retries & succeeds, 3rd deduped!
      const syncStore = new Set<string>()
      const syncSinkEvents: FirstPartyEvent[] = []
      const syncReceiver = new Map<string, FirstPartyEvent>()
      let syncFetchCalls = 0

      const syncForwarder = createDashboardEventForwarder({
        baseUrl: 'https://dash.example.test',
        projectId: 'p005-sync',
        env: 'production',
        token: 'tok_sync',
        maxRetries: 0,
        fetchImpl: async (_url, init) => {
          syncFetchCalls += 1
          if (syncFetchCalls === 1) {
            return new Response('Service Unavailable', { status: 503 })
          }
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
          const accepted: string[] = []
          const duplicates: string[] = []
          for (const ev of parsed.events) {
            if (syncReceiver.has(ev.event_id)) duplicates.push(ev.event_id)
            else {
              syncReceiver.set(ev.event_id, ev)
              accepted.push(ev.event_id)
            }
          }
          return new Response(JSON.stringify({ accepted, duplicates, rejected: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      })

      const sync1 = await recordServerConversion({
        projectId: 'p005-sync',
        env: 'production',
        eventName: 'checkout_completed',
        actorKey: 'user:u1',
        idempotencyKey: 'order_sync_503',
        dedupStore: syncStore,
        sink: (ev) => {
          syncSinkEvents.push(ev)
        },
        forwarder: syncForwarder,
      })
      expect(sync1.ok).toBe(false)
      expect(sync1.confirmed).toBe(false)
      expect(sync1.deduplicated).toBe(false)
      expect(syncFetchCalls).toBe(1)
      expect(syncSinkEvents).toHaveLength(1)
      expect(syncStore.size).toBe(0) // NOT prematurely deduped!

      const sync2 = await recordServerConversion({
        projectId: 'p005-sync',
        env: 'production',
        eventName: 'checkout_completed',
        actorKey: 'user:u1',
        idempotencyKey: 'order_sync_503',
        dedupStore: syncStore,
        sink: (ev) => {
          syncSinkEvents.push(ev)
        },
        forwarder: syncForwarder,
      })
      expect(sync2.ok).toBe(true)
      expect(sync2.confirmed).toBe(true)
      expect(sync2.deduplicated).toBe(false)
      expect(syncFetchCalls).toBe(2) // Executed 2nd attempt!
      expect(syncSinkEvents).toHaveLength(1) // Local sink still written strictly ONCE!
      expect(syncReceiver.size).toBe(1) // Receiver has strictly 1 valid record!
      expect(syncStore.size).toBe(1) // Permanently deduped ONLY after confirmation!

      const sync3 = await recordServerConversion({
        projectId: 'p005-sync',
        env: 'production',
        eventName: 'checkout_completed',
        actorKey: 'user:u1',
        idempotencyKey: 'order_sync_503',
        dedupStore: syncStore,
        sink: (ev) => {
          syncSinkEvents.push(ev)
        },
        forwarder: syncForwarder,
      })
      expect(sync3.ok).toBe(true)
      expect(sync3.deduplicated).toBe(true)
      expect(syncFetchCalls).toBe(2)
      expect(syncSinkEvents).toHaveLength(1)

      // 2. waitUntil path with maxRetries: 0 -> 1st attempt 503, 2nd attempt executes & confirms, 3rd deduped!
      const bgStore = new Set<string>()
      const bgSinkEvents: FirstPartyEvent[] = []
      const bgReceiver = new Map<string, FirstPartyEvent>()
      let bgFetchCalls = 0
      const bgWaits: Promise<unknown>[] = []

      const bgForwarder = createDashboardEventForwarder({
        baseUrl: 'https://dash.example.test',
        projectId: 'p005-bg',
        env: 'production',
        token: 'tok_bg',
        maxRetries: 0,
        fetchImpl: async (_url, init) => {
          bgFetchCalls += 1
          if (bgFetchCalls === 1) {
            return new Response('Service Unavailable', { status: 503 })
          }
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
          const accepted: string[] = []
          for (const ev of parsed.events) {
            bgReceiver.set(ev.event_id, ev)
            accepted.push(ev.event_id)
          }
          return new Response(JSON.stringify({ accepted, duplicates: [], rejected: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      })

      const bg1 = await recordServerConversion({
        projectId: 'p005-bg',
        env: 'production',
        eventName: 'checkout_completed',
        actorKey: 'user:u2',
        idempotencyKey: 'order_bg_503',
        dedupStore: bgStore,
        sink: (ev) => {
          bgSinkEvents.push(ev)
        },
        forwarder: bgForwarder,
        waitUntil: (p) => bgWaits.push(p),
      })
      expect(bg1.queued).toBe(true)
      expect(bg1.confirmed).toBe(false)
      expect(bg1.deduplicated).toBe(false)
      const bg1Delivery = await bg1.deliveryPromise
      expect(bg1Delivery).toMatchObject({
        ok: false,
        confirmed: false,
        sinkConfirmed: true,
        forwardConfirmed: false,
      })
      expect(bg1Delivery?.error).toContain('HTTP 503')
      expect(bgStore.size).toBe(0)

      const bg2 = await recordServerConversion({
        projectId: 'p005-bg',
        env: 'production',
        eventName: 'checkout_completed',
        actorKey: 'user:u2',
        idempotencyKey: 'order_bg_503',
        dedupStore: bgStore,
        sink: (ev) => {
          bgSinkEvents.push(ev)
        },
        forwarder: bgForwarder,
        waitUntil: (p) => bgWaits.push(p),
      })
      expect(bg2.deduplicated).toBe(false)
      const bg2Delivery = await bg2.deliveryPromise
      expect(bg2Delivery).toMatchObject({
        ok: true,
        confirmed: true,
        sinkConfirmed: true,
        forwardConfirmed: true,
      })
      expect(bgFetchCalls).toBe(2)
      expect(bgSinkEvents).toHaveLength(1)
      expect(bgReceiver.size).toBe(1)
      expect(bgStore.size).toBe(1)

      const bg3 = await recordServerConversion({
        projectId: 'p005-bg',
        env: 'production',
        eventName: 'checkout_completed',
        actorKey: 'user:u2',
        idempotencyKey: 'order_bg_503',
        dedupStore: bgStore,
        sink: (ev) => {
          bgSinkEvents.push(ev)
        },
        forwarder: bgForwarder,
        waitUntil: (p) => bgWaits.push(p),
      })
      expect(bg3.deduplicated).toBe(true)
      expect(bgFetchCalls).toBe(2)
      await Promise.all(bgWaits)

      // 3. Concurrent calls with same idempotencyKey coalesce safely (1 fetch, 1 sink), then release lock on failure
      const raceStore = new Set<string>()
      let releaseFirst!: () => void
      const gate = new Promise<void>((r) => {
        releaseFirst = r
      })
      let raceFetches = 0
      let raceSinks = 0
      const raceForwarder = createDashboardEventForwarder({
        baseUrl: 'https://dash.example.test',
        projectId: 'p005-race',
        env: 'production',
        token: 'tok_race',
        maxRetries: 0,
        fetchImpl: async (_url, init) => {
          raceFetches += 1
          if (raceFetches === 1) {
            await gate
            return new Response('<html>502 proxy</html>', {
              status: 200,
              headers: { 'content-type': 'text/html' },
            })
          }
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
          return new Response(
            JSON.stringify({ accepted: parsed.events.map((e) => e.event_id), duplicates: [], rejected: [] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
      })

      const pA = recordServerConversion({
        projectId: 'p005-race',
        env: 'production',
        eventName: 'paid',
        actorKey: 'user:u3',
        idempotencyKey: 'race_key_1',
        dedupStore: raceStore,
        sink: () => {
          raceSinks += 1
        },
        forwarder: raceForwarder,
      })
      const pB = recordServerConversion({
        projectId: 'p005-race',
        env: 'production',
        eventName: 'paid',
        actorKey: 'user:u3',
        idempotencyKey: 'race_key_1',
        dedupStore: raceStore,
        sink: () => {
          raceSinks += 1
        },
        forwarder: raceForwarder,
      })
      releaseFirst()
      const [resA, resB] = await Promise.all([pA, pB])
      expect(resA.ok).toBe(false)
      expect(resB.ok).toBe(false)
      expect(resB.deduplicated).toBe(true) // coalesced onto in-flight attempt A
      expect(raceFetches).toBe(1)
      expect(raceSinks).toBe(1)

      // After failed in-flight attempt settles, lock is released and retry succeeds cleanly
      const resC = await recordServerConversion({
        projectId: 'p005-race',
        env: 'production',
        eventName: 'paid',
        actorKey: 'user:u3',
        idempotencyKey: 'race_key_1',
        dedupStore: raceStore,
        sink: () => {
          raceSinks += 1
        },
        forwarder: raceForwarder,
      })
      expect(resC.ok).toBe(true)
      expect(resC.confirmed).toBe(true)
      expect(raceFetches).toBe(2)
      expect(raceSinks).toBe(1)

      // 4. Post-accept timeout + simulated process restart (new dedupStore) -> receiver returns duplicates=[event_id] -> confirmed!
      const timeoutReceiver = new Set<string>()
      let timeoutCalls = 0
      const timeoutForwarder = createDashboardEventForwarder({
        baseUrl: 'https://dash.example.test',
        projectId: 'p005-timeout',
        env: 'production',
        token: 'tok_timeout',
        maxRetries: 0,
        fetchImpl: async (_url, init) => {
          timeoutCalls += 1
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
          const ev = parsed.events[0]!
          if (timeoutCalls === 1) {
            timeoutReceiver.add(ev.event_id) // Receiver persisted it, then response timed out!
            throw new Error('AbortError: timeout after receiver persisted')
          }
          const already = timeoutReceiver.has(ev.event_id)
          if (!already) timeoutReceiver.add(ev.event_id)
          return new Response(
            JSON.stringify({
              accepted: already ? [] : [ev.event_id],
              duplicates: already ? [ev.event_id] : [],
              rejected: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
      })

      const t1 = await recordServerConversion({
        projectId: 'p005-timeout',
        env: 'production',
        eventName: 'paid',
        actorKey: 'user:u4',
        idempotencyKey: 'timeout_key_1',
        dedupStore: new Set<string>(),
        forwarder: timeoutForwarder,
      })
      expect(t1.ok).toBe(false)
      // Simulate process restart with a fresh empty dedupStore: deterministic event_id matches!
      const restartedStore = new Set<string>()
      const t2 = await recordServerConversion({
        projectId: 'p005-timeout',
        env: 'production',
        eventName: 'paid',
        actorKey: 'user:u4',
        idempotencyKey: 'timeout_key_1',
        dedupStore: restartedStore,
        forwarder: timeoutForwarder,
      })
      expect(t2.ok).toBe(true)
      expect(t2.confirmed).toBe(true)
      expect(t2.forwardResult?.duplicates).toBe(1)
      expect(timeoutReceiver.size).toBe(1)
      expect(restartedStore.size).toBe(1)
    })
  })

  describe('6. SEO Helpers (seo.ts)', () => {
    it('buildZeroClsFontCss emits metric-matched fallback @font-face and primary @font-face with font-display', () => {
      const css = buildZeroClsFontCss({
        family: 'Inter',
        localFallback: 'Arial',
        src: '/fonts/inter-var.woff2',
        sizeAdjust: 107.2,
        ascentOverride: '90.2%',
        descentOverride: 22.4,
        lineGapOverride: 0,
        fontDisplay: 'optional',
      })

      expect(css).toContain("font-family: 'Inter';")
      expect(css).toContain("src: url('/fonts/inter-var.woff2') format('woff2');")
      expect(css).toContain("font-family: 'Inter Fallback';")
      expect(css).toContain("src: local('Arial');")
      expect(css).toContain('font-display: optional;')
      expect(css).toContain('size-adjust: 107.2%;')
      expect(css).toContain('ascent-override: 90.2%;')
      expect(css).toContain('descent-override: 22.4%;')
      expect(css).toContain('line-gap-override: 0%;')

      // Array input defaults font-display to swap
      const multiCss = buildZeroClsFontCss([
        { family: 'Plus Jakarta Sans', localFallback: 'Helvetica Neue', sizeAdjust: 104 },
      ])
      expect(multiCss).toContain("font-family: 'Plus Jakarta Sans Fallback';")
      expect(multiCss).toContain('font-display: swap;')
    })

    it('buildPresetToolUrl appends string or object presets and UTM params safely on relative and absolute URLs', () => {
      const rel = buildPresetToolUrl('/tools/contrast', 'dark-mode', {
        source: 'seo_guide',
        medium: 'preset_cta',
        campaign: 'wcag_2026',
      })
      expect(rel).toBe(
        '/tools/contrast?preset=dark-mode&utm_source=seo_guide&utm_medium=preset_cta&utm_campaign=wcag_2026',
      )

      const abs = buildPresetToolUrl(
        'https://example.com/worksheet?lang=en#builder',
        { name: 'Emma Grace', style: 'cursive', empty: '', skip: undefined },
        { utm_source: 'pinterest', content: 'hero_sample' },
      )
      const parsed = new URL(abs)
      expect(parsed.origin).toBe('https://example.com')
      expect(parsed.pathname).toBe('/worksheet')
      expect(parsed.hash).toBe('#builder')
      expect(parsed.searchParams.get('lang')).toBe('en')
      expect(parsed.searchParams.get('name')).toBe('Emma Grace')
      expect(parsed.searchParams.get('style')).toBe('cursive')
      expect(parsed.searchParams.has('empty')).toBe(false)
      expect(parsed.searchParams.get('utm_source')).toBe('pinterest')
      expect(parsed.searchParams.get('utm_content')).toBe('hero_sample')
    })

    it('validateHreflangReciprocity passes valid reciprocal page sets and catches missing self-ref and non-reciprocal links', () => {
      const valid = validateHreflangReciprocity([
        {
          url: 'https://example.com/',
          locale: 'en',
          alternates: [
            { hreflang: 'en', href: 'https://example.com/' },
            { hreflang: 'es', href: 'https://example.com/es/' },
            { hreflang: 'x-default', href: 'https://example.com/' },
          ],
        },
        {
          url: 'https://example.com/es/',
          locale: 'es',
          alternates: [
            { hreflang: 'en', href: 'https://example.com/' },
            { hreflang: 'es', href: 'https://example.com/es/' },
            { hreflang: 'x-default', href: 'https://example.com/' },
          ],
        },
      ])
      expect(valid.ok).toBe(true)
      expect(valid.pagesChecked).toBe(2)
      expect(valid.issues).toEqual([])

      // Missing self-ref on / and non-reciprocal link from / -> /es/ (since /es/ omits en link back)
      const broken = validateHreflangReciprocity([
        {
          url: 'https://example.com/',
          locale: 'en',
          alternates: [
            { hreflang: 'es', href: 'https://example.com/es/' },
            { hreflang: 'fr', href: 'https://example.com/fr/' },
          ],
        },
        {
          url: 'https://example.com/es/',
          locale: 'es',
          alternates: [
            { hreflang: 'es', href: 'https://example.com/es/' },
            { hreflang: 'es', href: 'https://example.com/es/' },
          ],
        },
      ])
      expect(broken.ok).toBe(false)
      const codes = broken.issues.map((i) => i.code)
      expect(codes).toContain('MISSING_SELF_REFERENCE')
      expect(codes).toContain('NON_RECIPROCAL_LINK')
      expect(codes).toContain('MISSING_TARGET_PAGE')
      expect(codes).toContain('DUPLICATE_HREFLANG')
    })
  })
})
