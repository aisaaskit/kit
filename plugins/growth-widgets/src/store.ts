import { AisaasError } from '@aisaaskit/core'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type SqlDatabaseAdapter,
  type SqlDialect,
} from '@aisaaskit/kit/adapters'
import type {
  FeedbackCategory,
  FeedbackSubmission,
  GrowthWidgetsSqlBackend,
  GrowthWidgetsStore,
  ReferralClaimRecord,
  ReferralTrigger,
  SqlGrowthWidgetsStoreOptions,
  WaitlistEntry,
  WaitlistJoinResult,
  WaitlistStatusSnapshot,
} from './types.js'

function validateTablePrefix(tablePrefix: string): string {
  if (tablePrefix === '') return ''
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tablePrefix)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid SQL tablePrefix "${tablePrefix}": must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`,
    )
  }
  return tablePrefix
}

function isSqlDatabaseAdapter(backend: GrowthWidgetsSqlBackend): backend is SqlDatabaseAdapter {
  return (
    typeof (backend as SqlDatabaseAdapter).query === 'function' &&
    typeof (backend as SqlDatabaseAdapter).first === 'function' &&
    typeof (backend as SqlDatabaseAdapter).run === 'function'
  )
}

function resolveSqlAdapter(backend: GrowthWidgetsSqlBackend): SqlDatabaseAdapter {
  return isSqlDatabaseAdapter(backend)
    ? backend
    : createCloudflareD1Adapter(backend as D1DatabaseLike)
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // ignore malformed metadata
  }
  return {}
}

export function buildGrowthWidgetsSchemaStatements(
  tablePrefix = 'aisaas_',
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const prefix = validateTablePrefix(tablePrefix)
  const pkType = dialect === 'mysql' ? 'VARCHAR(191)' : 'TEXT'
  const keyType = dialect === 'mysql' ? 'VARCHAR(191)' : 'TEXT'
  const shortType = dialect === 'mysql' ? 'VARCHAR(64)' : 'TEXT'

  const waitlistMysqlIndexes =
    dialect === 'mysql'
      ? `,
  INDEX idx_${prefix}waitlist_created (created_at_ms, id),
  INDEX idx_${prefix}waitlist_referred_by (referred_by_code)`
      : ''
  const referralsMysqlIndexes =
    dialect === 'mysql'
      ? `,
  INDEX idx_${prefix}referral_claims_code (referral_code)`
      : ''
  const feedbackMysqlIndexes =
    dialect === 'mysql'
      ? `,
  INDEX idx_${prefix}feedback_created (created_at_ms)`
      : ''

  const waitlistTable = `CREATE TABLE IF NOT EXISTS ${prefix}waitlist_entries (
  id ${pkType} PRIMARY KEY,
  email ${keyType} NOT NULL UNIQUE,
  name TEXT,
  referral_code ${shortType} NOT NULL UNIQUE,
  referred_by_code ${shortType},
  source TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  metadata_json TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL${waitlistMysqlIndexes}
)`

  const referralsTable = `CREATE TABLE IF NOT EXISTS ${prefix}referral_claims (
  claim_id ${pkType} PRIMARY KEY,
  referral_code ${shortType} NOT NULL,
  referrer_id ${keyType} NOT NULL,
  referrer_email TEXT,
  referee_account_id ${keyType} NOT NULL,
  referee_email TEXT,
  trigger_type ${shortType} NOT NULL,
  referrer_credits INTEGER NOT NULL DEFAULT 0,
  referee_credits INTEGER NOT NULL DEFAULT 0,
  status ${shortType} NOT NULL DEFAULT 'claimed',
  metadata_json TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  UNIQUE(referee_account_id, trigger_type)${referralsMysqlIndexes}
)`

  const feedbackTable = `CREATE TABLE IF NOT EXISTS ${prefix}feedback_submissions (
  id ${pkType} PRIMARY KEY,
  category ${shortType} NOT NULL,
  message TEXT NOT NULL,
  email TEXT,
  page_url TEXT,
  rating INTEGER,
  account_id ${keyType},
  user_agent TEXT,
  metadata_json TEXT NOT NULL,
  ticket_forwarded INTEGER NOT NULL DEFAULT 0,
  ticket_id TEXT,
  created_at_ms BIGINT NOT NULL${feedbackMysqlIndexes}
)`

  if (dialect === 'mysql') {
    return [waitlistTable, referralsTable, feedbackTable]
  }

  return [
    waitlistTable,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}waitlist_created ON ${prefix}waitlist_entries (created_at_ms, id)`,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}waitlist_referred_by ON ${prefix}waitlist_entries (referred_by_code)`,
    referralsTable,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}referral_claims_code ON ${prefix}referral_claims (referral_code)`,
    feedbackTable,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}feedback_created ON ${prefix}feedback_submissions (created_at_ms DESC)`,
  ]
}

export const GROWTH_WIDGETS_SCHEMA_SQL: string = buildGrowthWidgetsSchemaStatements('aisaas_')
  .map((s) => `${s};`)
  .join('\n\n')

interface SqlWaitlistRow {
  id: string
  email: string
  name: string | null
  referral_code: string
  referred_by_code: string | null
  source: string | null
  utm_source: string | null
  utm_medium: string | null
  utm_campaign: string | null
  metadata_json: string | null
  created_at_ms: number | string
}

interface SqlReferralClaimRow {
  claim_id: string
  referral_code: string
  referrer_id: string
  referrer_email: string | null
  referee_account_id: string
  referee_email: string | null
  trigger_type: ReferralTrigger
  referrer_credits: number | string
  referee_credits: number | string
  status: 'claimed' | 'credited'
  metadata_json: string | null
  created_at_ms: number | string
}

interface SqlFeedbackRow {
  id: string
  category: FeedbackCategory
  message: string
  email: string | null
  page_url: string | null
  rating: number | string | null
  account_id: string | null
  user_agent: string | null
  metadata_json: string | null
  ticket_forwarded: number | string
  ticket_id: string | null
  created_at_ms: number | string
}

function hydrateWaitlist(row: SqlWaitlistRow): WaitlistEntry {
  return {
    id: row.id,
    email: row.email,
    name: row.name ?? null,
    referralCode: row.referral_code,
    referredByCode: row.referred_by_code ?? null,
    source: row.source ?? null,
    utmSource: row.utm_source ?? null,
    utmMedium: row.utm_medium ?? null,
    utmCampaign: row.utm_campaign ?? null,
    metadata: parseJsonObject(row.metadata_json),
    createdAtMs: Number(row.created_at_ms),
  }
}

function hydrateReferralClaim(row: SqlReferralClaimRow): ReferralClaimRecord {
  return {
    claimId: row.claim_id,
    referralCode: row.referral_code,
    referrerId: row.referrer_id,
    referrerEmail: row.referrer_email ?? null,
    refereeAccountId: row.referee_account_id,
    refereeEmail: row.referee_email ?? null,
    trigger: row.trigger_type,
    referrerCredits: Number(row.referrer_credits),
    refereeCredits: Number(row.referee_credits),
    status: row.status,
    metadata: parseJsonObject(row.metadata_json),
    createdAtMs: Number(row.created_at_ms),
  }
}

function hydrateFeedback(row: SqlFeedbackRow): FeedbackSubmission {
  return {
    id: row.id,
    category: row.category,
    message: row.message,
    email: row.email ?? null,
    pageUrl: row.page_url ?? null,
    rating: row.rating === null || row.rating === undefined ? null : Number(row.rating),
    accountId: row.account_id ?? null,
    userAgent: row.user_agent ?? null,
    metadata: parseJsonObject(row.metadata_json),
    ticketForwarded: Number(row.ticket_forwarded) === 1,
    ticketId: row.ticket_id ?? null,
    createdAtMs: Number(row.created_at_ms),
  }
}

export class SqlGrowthWidgetsStore implements GrowthWidgetsStore {
  private readonly sql: SqlDatabaseAdapter
  private readonly prefix: string
  private readonly dialect: SqlDialect

  constructor(backend: GrowthWidgetsSqlBackend, options: SqlGrowthWidgetsStoreOptions = {}) {
    this.sql = resolveSqlAdapter(backend)
    this.prefix = validateTablePrefix(options.tablePrefix ?? 'aisaas_')
    this.dialect = options.dialect ?? this.sql.dialect ?? 'sqlite'
  }

  private get waitlistTable(): string {
    return `${this.prefix}waitlist_entries`
  }

  private get referralsTable(): string {
    return `${this.prefix}referral_claims`
  }

  private get feedbackTable(): string {
    return `${this.prefix}feedback_submissions`
  }

  async init(): Promise<void> {
    const stmts = buildGrowthWidgetsSchemaStatements(this.prefix, this.dialect)
    for (const stmt of stmts) {
      await this.sql.run(stmt)
    }
  }

  private async computeWaitlistPosition(
    entry: WaitlistEntry,
    referralPositionBoost = 0,
  ): Promise<{ position: number; totalCount: number; referralCount: number }> {
    const aheadRow = await this.sql.first<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM ${this.waitlistTable}
       WHERE created_at_ms < ? OR (created_at_ms = ? AND id <= ?)`,
      [entry.createdAtMs, entry.createdAtMs, entry.id],
    )
    const totalRow = await this.sql.first<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM ${this.waitlistTable}`,
    )
    const refRow = await this.sql.first<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM ${this.waitlistTable} WHERE referred_by_code = ?`,
      [entry.referralCode],
    )

    const basePosition = Math.max(1, Number(aheadRow?.cnt ?? 1))
    const totalCount = Math.max(1, Number(totalRow?.cnt ?? 1))
    const referralCount = Math.max(0, Number(refRow?.cnt ?? 0))
    const boost =
      referralPositionBoost > 0 ? Math.floor(referralPositionBoost) * referralCount : 0
    const position = Math.max(1, basePosition - boost)
    return { position, totalCount, referralCount }
  }

  async joinWaitlist(input: {
    id: string
    email: string
    name?: string | null
    referralCode: string
    referredByCode?: string | null
    source?: string | null
    utmSource?: string | null
    utmMedium?: string | null
    utmCampaign?: string | null
    metadata?: Record<string, unknown>
    nowMs: number
    referralPositionBoost?: number
  }): Promise<WaitlistJoinResult> {
    const existing = await this.getWaitlistByEmail(input.email)
    if (existing) {
      const rank = await this.computeWaitlistPosition(existing, input.referralPositionBoost)
      return {
        entry: existing,
        alreadyJoined: true,
        ...rank,
      }
    }

    const insertSql =
      this.dialect === 'mysql'
        ? `INSERT IGNORE INTO ${this.waitlistTable} (
            id, email, name, referral_code, referred_by_code, source,
            utm_source, utm_medium, utm_campaign, metadata_json, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        : `INSERT INTO ${this.waitlistTable} (
            id, email, name, referral_code, referred_by_code, source,
            utm_source, utm_medium, utm_campaign, metadata_json, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (email) DO NOTHING`

    const res = await this.sql.run(insertSql, [
      input.id,
      input.email,
      input.name ?? null,
      input.referralCode,
      input.referredByCode ?? null,
      input.source ?? null,
      input.utmSource ?? null,
      input.utmMedium ?? null,
      input.utmCampaign ?? null,
      JSON.stringify(input.metadata ?? {}),
      input.nowMs,
    ])

    const persisted = await this.getWaitlistByEmail(input.email)
    if (!persisted) {
      throw new AisaasError('INTERNAL_ERROR', 'Failed to persist waitlist entry')
    }
    const alreadyJoined = res.changes === 0 && persisted.id !== input.id
    const rank = await this.computeWaitlistPosition(persisted, input.referralPositionBoost)
    return {
      entry: persisted,
      alreadyJoined,
      ...rank,
    }
  }

  async getWaitlistByEmail(email: string): Promise<WaitlistEntry | null> {
    const row = await this.sql.first<SqlWaitlistRow>(
      `SELECT id, email, name, referral_code, referred_by_code, source,
              utm_source, utm_medium, utm_campaign, metadata_json, created_at_ms
       FROM ${this.waitlistTable}
       WHERE email = ?`,
      [email],
    )
    return row ? hydrateWaitlist(row) : null
  }

  async getWaitlistByReferralCode(referralCode: string): Promise<WaitlistEntry | null> {
    const row = await this.sql.first<SqlWaitlistRow>(
      `SELECT id, email, name, referral_code, referred_by_code, source,
              utm_source, utm_medium, utm_campaign, metadata_json, created_at_ms
       FROM ${this.waitlistTable}
       WHERE referral_code = ?`,
      [referralCode],
    )
    return row ? hydrateWaitlist(row) : null
  }

  async getWaitlistStatusByReferralCode(
    referralCode: string,
    referralPositionBoost = 0,
  ): Promise<WaitlistStatusSnapshot | null> {
    const entry = await this.getWaitlistByReferralCode(referralCode)
    if (!entry) return null
    const rank = await this.computeWaitlistPosition(entry, referralPositionBoost)
    return {
      referralCode: entry.referralCode,
      ...rank,
    }
  }

  async createReferralClaim(input: {
    claimId: string
    referralCode: string
    referrerId: string
    referrerEmail?: string | null
    refereeAccountId: string
    refereeEmail?: string | null
    trigger: ReferralTrigger
    referrerCredits: number
    refereeCredits: number
    metadata?: Record<string, unknown>
    nowMs: number
  }): Promise<{ record: ReferralClaimRecord; alreadyClaimed: boolean }> {
    const existing = await this.getReferralClaim(input.refereeAccountId, input.trigger)
    if (existing) {
      return { record: existing, alreadyClaimed: true }
    }

    const insertSql =
      this.dialect === 'mysql'
        ? `INSERT IGNORE INTO ${this.referralsTable} (
            claim_id, referral_code, referrer_id, referrer_email,
            referee_account_id, referee_email, trigger_type,
            referrer_credits, referee_credits, status, metadata_json, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?)`
        : `INSERT INTO ${this.referralsTable} (
            claim_id, referral_code, referrer_id, referrer_email,
            referee_account_id, referee_email, trigger_type,
            referrer_credits, referee_credits, status, metadata_json, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?)
          ON CONFLICT (referee_account_id, trigger_type) DO NOTHING`

    const res = await this.sql.run(insertSql, [
      input.claimId,
      input.referralCode,
      input.referrerId,
      input.referrerEmail ?? null,
      input.refereeAccountId,
      input.refereeEmail ?? null,
      input.trigger,
      input.referrerCredits,
      input.refereeCredits,
      JSON.stringify(input.metadata ?? {}),
      input.nowMs,
    ])

    const persisted = await this.getReferralClaim(input.refereeAccountId, input.trigger)
    if (!persisted) {
      throw new AisaasError('INTERNAL_ERROR', 'Failed to persist referral claim')
    }
    const alreadyClaimed = res.changes === 0 && persisted.claimId !== input.claimId
    return { record: persisted, alreadyClaimed }
  }

  async markReferralClaimCredited(claimId: string): Promise<void> {
    await this.sql.run(
      `UPDATE ${this.referralsTable} SET status = 'credited' WHERE claim_id = ?`,
      [claimId],
    )
  }

  async getReferralClaim(
    refereeAccountId: string,
    trigger: ReferralTrigger,
  ): Promise<ReferralClaimRecord | null> {
    const row = await this.sql.first<SqlReferralClaimRow>(
      `SELECT claim_id, referral_code, referrer_id, referrer_email,
              referee_account_id, referee_email, trigger_type,
              referrer_credits, referee_credits, status, metadata_json, created_at_ms
       FROM ${this.referralsTable}
       WHERE referee_account_id = ? AND trigger_type = ?`,
      [refereeAccountId, trigger],
    )
    return row ? hydrateReferralClaim(row) : null
  }

  async saveFeedback(input: {
    id: string
    category: FeedbackCategory
    message: string
    email?: string | null
    pageUrl?: string | null
    rating?: number | null
    accountId?: string | null
    userAgent?: string | null
    metadata?: Record<string, unknown>
    nowMs: number
  }): Promise<FeedbackSubmission> {
    await this.sql.run(
      `INSERT INTO ${this.feedbackTable} (
        id, category, message, email, page_url, rating, account_id,
        user_agent, metadata_json, ticket_forwarded, ticket_id, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
      [
        input.id,
        input.category,
        input.message,
        input.email ?? null,
        input.pageUrl ?? null,
        input.rating ?? null,
        input.accountId ?? null,
        input.userAgent ?? null,
        JSON.stringify(input.metadata ?? {}),
        input.nowMs,
      ],
    )

    return {
      id: input.id,
      category: input.category,
      message: input.message,
      email: input.email ?? null,
      pageUrl: input.pageUrl ?? null,
      rating: input.rating ?? null,
      accountId: input.accountId ?? null,
      userAgent: input.userAgent ?? null,
      metadata: { ...(input.metadata ?? {}) },
      ticketForwarded: false,
      ticketId: null,
      createdAtMs: input.nowMs,
    }
  }

  async markFeedbackForwarded(id: string, ticketId: string | null): Promise<void> {
    await this.sql.run(
      `UPDATE ${this.feedbackTable} SET ticket_forwarded = 1, ticket_id = ? WHERE id = ?`,
      [ticketId, id],
    )
  }

  async listFeedback(
    options: { limit?: number; category?: FeedbackCategory } = {},
  ): Promise<FeedbackSubmission[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))
    const rows = options.category
      ? await this.sql.query<SqlFeedbackRow>(
          `SELECT id, category, message, email, page_url, rating, account_id,
                  user_agent, metadata_json, ticket_forwarded, ticket_id, created_at_ms
           FROM ${this.feedbackTable}
           WHERE category = ?
           ORDER BY created_at_ms DESC
           LIMIT ?`,
          [options.category, limit],
        )
      : await this.sql.query<SqlFeedbackRow>(
          `SELECT id, category, message, email, page_url, rating, account_id,
                  user_agent, metadata_json, ticket_forwarded, ticket_id, created_at_ms
           FROM ${this.feedbackTable}
           ORDER BY created_at_ms DESC
           LIMIT ?`,
          [limit],
        )
    return rows.map(hydrateFeedback)
  }
}

export class InMemoryGrowthWidgetsStore implements GrowthWidgetsStore {
  private readonly waitlistByEmail = new Map<string, WaitlistEntry>()
  private readonly waitlistByCode = new Map<string, WaitlistEntry>()
  private readonly referralClaims = new Map<string, ReferralClaimRecord>()
  private readonly feedbackItems: FeedbackSubmission[] = []

  async init(): Promise<void> {
    // no-op
  }

  private computeRank(
    entry: WaitlistEntry,
    referralPositionBoost = 0,
  ): { position: number; totalCount: number; referralCount: number } {
    const entries = [...this.waitlistByEmail.values()]
    const ahead = entries.filter(
      (item) =>
        item.createdAtMs < entry.createdAtMs ||
        (item.createdAtMs === entry.createdAtMs && item.id <= entry.id),
    ).length
    const referralCount = entries.filter((item) => item.referredByCode === entry.referralCode).length
    const boost =
      referralPositionBoost > 0 ? Math.floor(referralPositionBoost) * referralCount : 0
    return {
      position: Math.max(1, ahead - boost),
      totalCount: Math.max(1, entries.length),
      referralCount,
    }
  }

  async joinWaitlist(input: {
    id: string
    email: string
    name?: string | null
    referralCode: string
    referredByCode?: string | null
    source?: string | null
    utmSource?: string | null
    utmMedium?: string | null
    utmCampaign?: string | null
    metadata?: Record<string, unknown>
    nowMs: number
    referralPositionBoost?: number
  }): Promise<WaitlistJoinResult> {
    const existing = this.waitlistByEmail.get(input.email)
    if (existing) {
      return {
        entry: structuredClone(existing),
        alreadyJoined: true,
        ...this.computeRank(existing, input.referralPositionBoost),
      }
    }

    const entry: WaitlistEntry = {
      id: input.id,
      email: input.email,
      name: input.name ?? null,
      referralCode: input.referralCode,
      referredByCode: input.referredByCode ?? null,
      source: input.source ?? null,
      utmSource: input.utmSource ?? null,
      utmMedium: input.utmMedium ?? null,
      utmCampaign: input.utmCampaign ?? null,
      metadata: structuredClone(input.metadata ?? {}),
      createdAtMs: input.nowMs,
    }
    this.waitlistByEmail.set(entry.email, entry)
    this.waitlistByCode.set(entry.referralCode, entry)
    return {
      entry: structuredClone(entry),
      alreadyJoined: false,
      ...this.computeRank(entry, input.referralPositionBoost),
    }
  }

  async getWaitlistByEmail(email: string): Promise<WaitlistEntry | null> {
    const entry = this.waitlistByEmail.get(email)
    return entry ? structuredClone(entry) : null
  }

  async getWaitlistByReferralCode(referralCode: string): Promise<WaitlistEntry | null> {
    const entry = this.waitlistByCode.get(referralCode)
    return entry ? structuredClone(entry) : null
  }

  async getWaitlistStatusByReferralCode(
    referralCode: string,
    referralPositionBoost = 0,
  ): Promise<WaitlistStatusSnapshot | null> {
    const entry = this.waitlistByCode.get(referralCode)
    if (!entry) return null
    return {
      referralCode: entry.referralCode,
      ...this.computeRank(entry, referralPositionBoost),
    }
  }

  async createReferralClaim(input: {
    claimId: string
    referralCode: string
    referrerId: string
    referrerEmail?: string | null
    refereeAccountId: string
    refereeEmail?: string | null
    trigger: ReferralTrigger
    referrerCredits: number
    refereeCredits: number
    metadata?: Record<string, unknown>
    nowMs: number
  }): Promise<{ record: ReferralClaimRecord; alreadyClaimed: boolean }> {
    const key = `${input.refereeAccountId}:${input.trigger}`
    const existing = this.referralClaims.get(key)
    if (existing) {
      return { record: structuredClone(existing), alreadyClaimed: true }
    }
    const record: ReferralClaimRecord = {
      claimId: input.claimId,
      referralCode: input.referralCode,
      referrerId: input.referrerId,
      referrerEmail: input.referrerEmail ?? null,
      refereeAccountId: input.refereeAccountId,
      refereeEmail: input.refereeEmail ?? null,
      trigger: input.trigger,
      referrerCredits: input.referrerCredits,
      refereeCredits: input.refereeCredits,
      status: 'claimed',
      metadata: structuredClone(input.metadata ?? {}),
      createdAtMs: input.nowMs,
    }
    this.referralClaims.set(key, record)
    return { record: structuredClone(record), alreadyClaimed: false }
  }

  async markReferralClaimCredited(claimId: string): Promise<void> {
    for (const record of this.referralClaims.values()) {
      if (record.claimId === claimId) {
        record.status = 'credited'
        return
      }
    }
  }

  async getReferralClaim(
    refereeAccountId: string,
    trigger: ReferralTrigger,
  ): Promise<ReferralClaimRecord | null> {
    const record = this.referralClaims.get(`${refereeAccountId}:${trigger}`)
    return record ? structuredClone(record) : null
  }

  async saveFeedback(input: {
    id: string
    category: FeedbackCategory
    message: string
    email?: string | null
    pageUrl?: string | null
    rating?: number | null
    accountId?: string | null
    userAgent?: string | null
    metadata?: Record<string, unknown>
    nowMs: number
  }): Promise<FeedbackSubmission> {
    const submission: FeedbackSubmission = {
      id: input.id,
      category: input.category,
      message: input.message,
      email: input.email ?? null,
      pageUrl: input.pageUrl ?? null,
      rating: input.rating ?? null,
      accountId: input.accountId ?? null,
      userAgent: input.userAgent ?? null,
      metadata: structuredClone(input.metadata ?? {}),
      ticketForwarded: false,
      ticketId: null,
      createdAtMs: input.nowMs,
    }
    this.feedbackItems.push(submission)
    return structuredClone(submission)
  }

  async markFeedbackForwarded(id: string, ticketId: string | null): Promise<void> {
    const item = this.feedbackItems.find((entry) => entry.id === id)
    if (item) {
      item.ticketForwarded = true
      item.ticketId = ticketId
    }
  }

  async listFeedback(
    options: { limit?: number; category?: FeedbackCategory } = {},
  ): Promise<FeedbackSubmission[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))
    const filtered = options.category
      ? this.feedbackItems.filter((item) => item.category === options.category)
      : [...this.feedbackItems]
    return filtered
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .slice(0, limit)
      .map((item) => structuredClone(item))
  }
}
