import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { D1DatabaseLike, D1PreparedStatementLike } from '../adapters.js'
import { createEmailSender, type SendEmailInput } from '../email.js'
import {
  DEFAULT_FREE_MANUAL_SCAN_LIMIT,
  WEEKLY_PATROL_SCHEMA_SQL,
  buildWeeklyPatrolDigestEmail,
  buildWeeklyPatrolSchemaStatements,
  createWeeklyPatrolStore,
  diffPatrolSnapshot,
  evaluatePatrolEntitlement,
  getIsoWeekPeriodKey,
  runWeeklyPatrolBatch,
  type PatrolSnapshot,
} from '../weekly-patrol.js'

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

  return {
    d1: {
      prepare: (query: string) => makeStmt(query),
      async exec(query: string) {
        db.exec(query)
      },
    },
    db,
    close: () => db.close(),
  }
}

describe('@aisaaskit/kit/weekly-patrol', () => {
  let d1: D1DatabaseLike
  let sqliteDb: NodeSqliteDatabase
  let closeDb: () => void

  beforeEach(async () => {
    const setup = await createMockD1OverSqlite()
    d1 = setup.d1
    sqliteDb = setup.db
    closeDb = setup.close
    sqliteDb.exec(WEEKLY_PATROL_SCHEMA_SQL)
  })

  afterEach(() => {
    closeDb()
  })

  it('enforces free manual scan limits and Pro-only weekly patrol entitlement', () => {
    expect(DEFAULT_FREE_MANUAL_SCAN_LIMIT).toBe(3)
    expect(
      evaluatePatrolEntitlement({
        isPro: false,
        freeManualScansUsed: 2,
        action: 'manual_scan',
      }),
    ).toMatchObject({
      allowed: true,
      upgradeRequired: false,
      remainingFreeScans: 1,
      triggerSource: null,
    })

    expect(
      evaluatePatrolEntitlement({
        isPro: false,
        freeManualScansUsed: 3,
        action: 'manual_scan',
      }),
    ).toMatchObject({
      allowed: false,
      upgradeRequired: true,
      remainingFreeScans: 0,
      triggerSource: 'manual_scan_limit',
    })

    expect(
      evaluatePatrolEntitlement({
        isPro: false,
        freeManualScansUsed: 0,
        action: 'enable_weekly_patrol',
      }),
    ).toMatchObject({
      allowed: false,
      upgradeRequired: true,
      triggerSource: 'weekly_patrol_upgrade',
    })

    expect(
      evaluatePatrolEntitlement({
        isPro: true,
        freeManualScansUsed: 100,
        action: 'enable_weekly_patrol',
      }),
    ).toMatchObject({
      allowed: true,
      upgradeRequired: false,
      triggerSource: null,
    })
  })

  it('diffs snapshots accurately and computes ISO week period keys & digest emails', () => {
    expect(getIsoWeekPeriodKey('2026-12-28T12:00:00.000Z')).toBe('2026-W53')
    expect(getIsoWeekPeriodKey('2026-01-05T00:00:00.000Z')).toBe('2026-W02')

    const prev: PatrolSnapshot = {
      capturedAt: '2026-12-21T00:00:00.000Z',
      score: 90,
      metrics: { brokenLinks: 0, missingAlt: 2 },
      findings: [{ id: 'alt_img', title: '2 images missing alt', severity: 'warning' }],
    }
    const curr: PatrolSnapshot = {
      capturedAt: '2026-12-28T00:00:00.000Z',
      score: 72,
      metrics: { brokenLinks: 3, missingAlt: 0 },
      findings: [{ id: 'broken_checkout', title: 'Checkout link 404', severity: 'critical' }],
    }

    const diff = diffPatrolSnapshot(prev, curr)
    expect(diff.isBaseline).toBe(false)
    expect(diff.hasChanges).toBe(true)
    expect(diff.scoreDelta).toBe(-18)
    expect(diff.severity).toBe('critical')
    expect(diff.addedFindings.map((f) => f.id)).toEqual(['broken_checkout'])
    expect(diff.resolvedFindings.map((f) => f.id)).toEqual(['alt_img'])
    expect(diff.metricDeltas).toEqual([
      { key: 'brokenLinks', before: 0, after: 3, delta: 3 },
      { key: 'missingAlt', before: 2, after: 0, delta: -2 },
    ])

    const unchanged = diffPatrolSnapshot(prev, { ...prev, capturedAt: '2026-12-28T00:00:00.000Z' })
    expect(unchanged.hasChanges).toBe(false)
    expect(unchanged.severity).toBe('none')

    const email = buildWeeklyPatrolDigestEmail({
      appName: 'SiteGuard',
      targetUrl: 'https://shop.example.com',
      reportUrl: 'https://siteguard.example.com/reports/r1',
      unsubscribeUrl: 'https://siteguard.example.com/api/patrol/unsubscribe?token=tok_1',
      periodKey: '2026-W53',
      diff,
      postalAddress: '123 Main St, Austin, TX 78701',
    })
    expect(email.subject).toContain('SiteGuard')
    expect(email.trackedUrl).toContain('utm_medium=weekly_patrol')
    expect(email.html).toContain('Checkout link 404')
    expect(email.html).toContain('123 Main St, Austin, TX 78701')
    expect(email.html).toContain('unsubscribe?token=tok_1')
    expect(email.text).toContain('Unsubscribe:')
  })

  it('runs weekly patrol batch idempotently, skips unchanged/free/unsubscribed monitors, and sends digest emails', async () => {
    expect(buildWeeklyPatrolSchemaStatements('mysql')[0]).toContain('VARCHAR(128)')

    const store = createWeeklyPatrolStore(d1)
    const baseline: PatrolSnapshot = {
      capturedAt: '2026-12-21T00:00:00.000Z',
      score: 85,
      findings: [{ id: 'h1', title: 'Missing H1', severity: 'warning' }],
    }

    const mChanged = await store.upsertMonitor({
      userId: 'u1',
      email: 'u1@example.com',
      targetUrl: 'https://changed.example.com',
      toolId: 'seo_audit',
      isPro: true,
      lastSnapshot: baseline,
    })
    const mUnchanged = await store.upsertMonitor({
      userId: 'u2',
      email: 'u2@example.com',
      targetUrl: 'https://steady.example.com',
      toolId: 'seo_audit',
      isPro: true,
      lastSnapshot: baseline,
    })
    await store.upsertMonitor({
      userId: 'u3',
      email: 'u3@example.com',
      targetUrl: 'https://free.example.com',
      toolId: 'seo_audit',
      isPro: false,
      lastSnapshot: baseline,
    })

    const sentInputs: SendEmailInput[] = []
    const baseSender = createEmailSender({ provider: 'dry_run', from: 'alerts@siteguard.example.com' })
    const sender = {
      provider: baseSender.provider,
      async send(input: SendEmailInput) {
        sentInputs.push(input)
        return baseSender.send(input)
      },
    }

    const run1 = await runWeeklyPatrolBatch({
      db: d1,
      sender,
      appName: 'SiteGuard',
      baseUrl: 'https://siteguard.example.com',
      periodKey: '2026-W53',
      scanTarget: async (monitor) => {
        if (monitor.id === mChanged.id) {
          return {
            capturedAt: '2026-12-28T00:00:00.000Z',
            score: 70,
            findings: [
              { id: 'h1', title: 'Missing H1', severity: 'warning' },
              { id: 'ssl', title: 'SSL cert expiring', severity: 'critical' },
            ],
          }
        }
        return { ...baseline, capturedAt: '2026-12-28T00:00:00.000Z' }
      },
    })

    expect(run1.periodKey).toBe('2026-W53')
    expect(run1.scannedCount).toBe(2) // free monitor excluded
    expect(run1.changedCount).toBe(1)
    expect(run1.emailsSent).toBe(1)
    expect(run1.skippedUnchanged).toBe(1)
    expect(run1.skippedDuplicate).toBe(0)
    expect(run1.failedCount).toBe(0)
    expect(sentInputs).toHaveLength(1)
    expect(sentInputs[0].to).toBe('u1@example.com')
    expect(sentInputs[0].unsubscribeUrl).toContain(mChanged.unsubscribeToken)

    // Re-running same ISO week periodKey is strictly idempotent (zero duplicate scans/emails)
    const run2 = await runWeeklyPatrolBatch({
      db: d1,
      sender,
      appName: 'SiteGuard',
      baseUrl: 'https://siteguard.example.com',
      periodKey: '2026-W53',
      scanTarget: async () => {
        throw new Error('Should not re-scan already recorded monitor for same periodKey')
      },
    })
    expect(run2.emailsSent).toBe(0)
    expect(run2.skippedDuplicate).toBe(2)
    expect(sentInputs).toHaveLength(1)

    // Unsubscribe stops future weeks
    const unsub = await store.unsubscribeByToken(mUnchanged.unsubscribeToken)
    expect(unsub).toEqual({ unsubscribed: true, monitorId: mUnchanged.id })
    const remainingActive = await store.listActiveMonitors()
    expect(remainingActive.map((m) => m.id)).toEqual([mChanged.id])
  })
})
