import { ActionEntitlementBucket, AisaasError } from '@aisaaskit/core'
import type { RateLimitBackingStore, SqlDatabaseAdapter, SqlDialect } from './adapters.js'
import { Actor } from './auth.js'
import { DailyCostCircuitBreaker, QuotaLedger, QuotaReservation } from './usage.js'

export const DEFAULT_DUAL_BUCKET_MAX_ENTRIES = 10_000

export interface DualBucketConfig {
  windowMs: number
  maxAttempts: number
  maxDeliveries: number
  now?: () => number
  backingStore?: RateLimitBackingStore
  /**
   * Maximum number of active window entries retained in the in-memory Map.
   * Expired entries are pruned automatically; if active entries exceed this cap,
   * the oldest windows are evicted so memory stays strictly bounded on long-lived isolates.
   * Defaults to `10_000`.
   */
  maxEntries?: number
}

interface BucketWindowState {
  windowStartMs: number
  attempts: number
  deliveredResources: Set<string>
}

export interface DualBucketSnapshot {
  attempts: number
  deliveries: number
  remainingAttempts: number
  remainingDeliveries: number
}

/**
 * Dual-bucket anti-abuse rate limiter:
 * - `attempt` bucket counts EVERY call (including failed/invalid calls) to stop scrapers/brute-force.
 * - `delivery` bucket counts ONLY successful deliveries AND deduplicates by `resourceKey`
 *   so re-fetching the same resource within the window does not double-charge delivery quota.
 */
export class DualBucketRateLimiter {
  private readonly windows = new Map<string, BucketWindowState>()
  private readonly now: () => number
  private readonly maxEntries: number
  private lastPruneMs: number | null = null

  constructor(private readonly config: DualBucketConfig) {
    if (
      config.maxEntries !== undefined &&
      (!Number.isInteger(config.maxEntries) || config.maxEntries <= 0)
    ) {
      throw new AisaasError('VALIDATION_ERROR', 'maxEntries must be a positive integer')
    }
    this.now = config.now ?? (() => Date.now())
    this.maxEntries = config.maxEntries ?? DEFAULT_DUAL_BUCKET_MAX_ENTRIES
  }

  /** Number of entries currently held in the in-memory window map. */
  get size(): number {
    return this.windows.size
  }

  /**
   * Evicts all expired in-memory window entries as of `nowMs` and returns the number removed.
   */
  prune(nowMs = this.now()): number {
    let removed = 0
    for (const [key, win] of this.windows) {
      if (nowMs - win.windowStartMs >= this.config.windowMs) {
        this.windows.delete(key)
        removed += 1
      }
    }
    this.lastPruneMs = nowMs
    return removed
  }

  private maybePeriodicPrune(nowMs: number): void {
    if (this.lastPruneMs === null) {
      this.lastPruneMs = nowMs
      return
    }
    if (this.windows.size > 0 && nowMs - this.lastPruneMs >= this.config.windowMs) {
      this.prune(nowMs)
    }
  }

  private evictToCapacity(nowMs: number): void {
    if (this.windows.size < this.maxEntries) return

    // Map preserves insertion order (oldest windows first when fresh windows are appended).
    // Evict expired head entries first in O(1) amortized time.
    for (const [key, win] of this.windows) {
      if (nowMs - win.windowStartMs >= this.config.windowMs) {
        this.windows.delete(key)
      } else {
        break
      }
    }

    // If still at/above capacity with active entries, evict oldest entries to enforce strict bound.
    while (this.windows.size >= this.maxEntries) {
      const oldestKey = this.windows.keys().next().value
      if (oldestKey === undefined) break
      this.windows.delete(oldestKey)
    }
  }

  private createFreshWindow(nowMs: number): BucketWindowState {
    return {
      windowStartMs: nowMs,
      attempts: 0,
      deliveredResources: new Set<string>(),
    }
  }

  private peekWindow(subjectKey: string, feature: string): BucketWindowState {
    const key = `${subjectKey}\0${feature}`
    const nowMs = this.now()
    this.maybePeriodicPrune(nowMs)
    const existing = this.windows.get(key)
    if (!existing) {
      return this.createFreshWindow(nowMs)
    }
    if (nowMs - existing.windowStartMs >= this.config.windowMs) {
      this.windows.delete(key)
      return this.createFreshWindow(nowMs)
    }
    return existing
  }

  private getWindow(subjectKey: string, feature: string): BucketWindowState {
    const key = `${subjectKey}\0${feature}`
    const nowMs = this.now()
    this.maybePeriodicPrune(nowMs)
    const existing = this.windows.get(key)
    if (existing) {
      if (nowMs - existing.windowStartMs < this.config.windowMs) {
        return existing
      }
      // Remove before re-inserting so the fresh window is placed at the tail (newest).
      this.windows.delete(key)
    }
    this.evictToCapacity(nowMs)
    const fresh = this.createFreshWindow(nowMs)
    this.windows.set(key, fresh)
    return fresh
  }

  recordAttempt(subjectKey: string, feature: string): DualBucketSnapshot {
    const win = this.getWindow(subjectKey, feature)
    if (win.attempts >= this.config.maxAttempts) {
      throw new AisaasError(
        'RATE_LIMITED',
        `Attempt rate limit exceeded (${this.config.maxAttempts}) for feature "${feature}"`,
        { details: { bucket: 'attempt', feature, limit: this.config.maxAttempts } },
      )
    }
    win.attempts += 1
    return this.snapshotForWindow(win)
  }

  checkDeliveryAllowed(subjectKey: string, feature: string, resourceKey?: string): boolean {
    const win = this.peekWindow(subjectKey, feature)
    if (resourceKey && win.deliveredResources.has(resourceKey)) {
      return true
    }
    return win.deliveredResources.size < this.config.maxDeliveries
  }

  recordDelivery(
    subjectKey: string,
    feature: string,
    resourceKey: string,
  ): { deduplicated: boolean; snapshot: DualBucketSnapshot } {
    const win = this.getWindow(subjectKey, feature)
    if (win.deliveredResources.has(resourceKey)) {
      return { deduplicated: true, snapshot: this.snapshotForWindow(win) }
    }
    if (win.deliveredResources.size >= this.config.maxDeliveries) {
      throw new AisaasError(
        'QUOTA_EXCEEDED',
        `Delivery quota exceeded (${this.config.maxDeliveries}) for feature "${feature}"`,
        { details: { bucket: 'delivery', feature, limit: this.config.maxDeliveries } },
      )
    }
    win.deliveredResources.add(resourceKey)
    return { deduplicated: false, snapshot: this.snapshotForWindow(win) }
  }

  getSnapshot(subjectKey: string, feature: string): DualBucketSnapshot {
    return this.snapshotForWindow(this.peekWindow(subjectKey, feature))
  }

  private async loadWindowAsync(subjectKey: string, feature: string): Promise<{
    key: string
    win: BucketWindowState
    nowMs: number
  }> {
    const key = `${subjectKey}\0${feature}`
    const nowMs = this.now()
    const store = this.config.backingStore
    if (!store) {
      return { key, win: this.getWindow(subjectKey, feature), nowMs }
    }
    const persisted = await store.getWindow(key)
    if (!persisted || nowMs - persisted.windowStartMs >= this.config.windowMs) {
      const fresh: BucketWindowState = {
        windowStartMs: nowMs,
        attempts: 0,
        deliveredResources: new Set<string>(),
      }
      return { key, win: fresh, nowMs }
    }
    return {
      key,
      win: {
        windowStartMs: persisted.windowStartMs,
        attempts: persisted.attempts,
        deliveredResources: new Set<string>(persisted.deliveredResources),
      },
      nowMs,
    }
  }

  private async saveWindowAsync(
    key: string,
    win: BucketWindowState,
    nowMs: number,
  ): Promise<void> {
    const store = this.config.backingStore
    if (!store) return
    const remainingMs = Math.max(1000, win.windowStartMs + this.config.windowMs - nowMs)
    const ttlSec = Math.max(1, Math.ceil(remainingMs / 1000))
    await store.saveWindow(
      key,
      {
        windowStartMs: win.windowStartMs,
        attempts: win.attempts,
        deliveredResources: [...win.deliveredResources],
      },
      ttlSec,
    )
  }

  async recordAttemptAsync(subjectKey: string, feature: string): Promise<DualBucketSnapshot> {
    if (!this.config.backingStore) {
      return this.recordAttempt(subjectKey, feature)
    }
    const { key, win, nowMs } = await this.loadWindowAsync(subjectKey, feature)
    if (win.attempts >= this.config.maxAttempts) {
      throw new AisaasError(
        'RATE_LIMITED',
        `Attempt rate limit exceeded (${this.config.maxAttempts}) for feature "${feature}"`,
        { details: { bucket: 'attempt', feature, limit: this.config.maxAttempts } },
      )
    }
    win.attempts += 1
    await this.saveWindowAsync(key, win, nowMs)
    return this.snapshotForWindow(win)
  }

  async checkDeliveryAllowedAsync(
    subjectKey: string,
    feature: string,
    resourceKey?: string,
  ): Promise<boolean> {
    if (!this.config.backingStore) {
      return this.checkDeliveryAllowed(subjectKey, feature, resourceKey)
    }
    const { win } = await this.loadWindowAsync(subjectKey, feature)
    if (resourceKey && win.deliveredResources.has(resourceKey)) {
      return true
    }
    return win.deliveredResources.size < this.config.maxDeliveries
  }

  async recordDeliveryAsync(
    subjectKey: string,
    feature: string,
    resourceKey: string,
  ): Promise<{ deduplicated: boolean; snapshot: DualBucketSnapshot }> {
    if (!this.config.backingStore) {
      return this.recordDelivery(subjectKey, feature, resourceKey)
    }
    const { key, win, nowMs } = await this.loadWindowAsync(subjectKey, feature)
    if (win.deliveredResources.has(resourceKey)) {
      return { deduplicated: true, snapshot: this.snapshotForWindow(win) }
    }
    if (win.deliveredResources.size >= this.config.maxDeliveries) {
      throw new AisaasError(
        'QUOTA_EXCEEDED',
        `Delivery quota exceeded (${this.config.maxDeliveries}) for feature "${feature}"`,
        { details: { bucket: 'delivery', feature, limit: this.config.maxDeliveries } },
      )
    }
    win.deliveredResources.add(resourceKey)
    await this.saveWindowAsync(key, win, nowMs)
    return { deduplicated: false, snapshot: this.snapshotForWindow(win) }
  }

  async getSnapshotAsync(subjectKey: string, feature: string): Promise<DualBucketSnapshot> {
    if (!this.config.backingStore) {
      return this.getSnapshot(subjectKey, feature)
    }
    const { win } = await this.loadWindowAsync(subjectKey, feature)
    return this.snapshotForWindow(win)
  }

  private snapshotForWindow(win: BucketWindowState): DualBucketSnapshot {
    return {
      attempts: win.attempts,
      deliveries: win.deliveredResources.size,
      remainingAttempts: Math.max(0, this.config.maxAttempts - win.attempts),
      remainingDeliveries: Math.max(0, this.config.maxDeliveries - win.deliveredResources.size),
    }
  }
}

export interface FeaturePlanLimit {
  enabled: boolean
  quota?: number
}

export type PlanEntitlementMatrix = Record<string, Record<string, FeaturePlanLimit>>

export interface EntitlementRequireInput {
  actor: Actor
  feature: string
  operationId: string
  reserve?: number
  bucket?: ActionEntitlementBucket
  resourceKey?: string
  estimatedCostUsd?: number
  globalDailyCostCapUsd?: number
}

export interface EntitlementLease {
  operationId: string
  deduplicatedDelivery: boolean
  reservation: QuotaReservation | null
  effectivePlan?: string
  activePass?: EntitlementPass
  settle(): Promise<void>
  release(reason?: string): Promise<void>
  markPendingReconcile(reason?: string): Promise<void>
}

export interface EntitlementPass {
  passId: string
  subjectKey: string
  plan: string
  /** Optional feature allowlist; when omitted/empty, applies to all features of `plan`. */
  features?: readonly string[]
  grantedAtMs: number
  expiresAtMs: number
  revokedAtMs?: number | null
  sourceOrderId?: string
  metadata?: Record<string, unknown>
}

export interface GrantEntitlementPassInput {
  passId?: string
  subjectKey: string
  plan: string
  /** Pass duration in milliseconds (e.g. `7 * 24 * 60 * 60 * 1000` for a 7-day Launch Pass). */
  durationMs?: number
  /** Explicit expiration epoch ms. Takes precedence over `durationMs`. */
  expiresAtMs?: number
  grantedAtMs?: number
  features?: readonly string[]
  sourceOrderId?: string
  metadata?: Record<string, unknown>
}

export interface EntitlementPassStore {
  grantPass(input: GrantEntitlementPassInput): Promise<EntitlementPass>
  getActivePasses(subjectKey: string, nowMs?: number): Promise<EntitlementPass[]>
  revokePass(passId: string, nowMs?: number): Promise<boolean>
}

export interface WelcomeUnlockRecord {
  subjectKey: string
  feature: string
  grantedAtMs: number
  consumedAtMs: number | null
  resourceKey?: string | null
  metadata?: Record<string, unknown>
}

export interface WelcomeUnlockStore {
  get(subjectKey: string, feature: string): Promise<WelcomeUnlockRecord | null>
  grantIfAbsent(record: WelcomeUnlockRecord): Promise<{ granted: boolean; record: WelcomeUnlockRecord }>
  consumeAtomic(
    subjectKey: string,
    feature: string,
    nowMs: number,
    resourceKey?: string,
  ): Promise<{ consumed: boolean; alreadyConsumed: boolean; record: WelcomeUnlockRecord | null }>
}

export interface GrantWelcomeUnlockInput {
  subjectKey: string
  feature: string
  nowMs?: number
  metadata?: Record<string, unknown>
}

export interface GrantWelcomeUnlockResult {
  granted: boolean
  alreadyGranted: boolean
  record: WelcomeUnlockRecord
}

export interface ConsumeWelcomeUnlockInput {
  subjectKey: string
  feature: string
  resourceKey?: string
  nowMs?: number
  /**
   * When true (default), atomically grants a first-time unlock if not already pre-granted
   * and immediately consumes it. Set to `false` to require an explicit prior `grantWelcomeUnlock`.
   */
  autoGrant?: boolean
  metadata?: Record<string, unknown>
}

export interface ConsumeWelcomeUnlockResult {
  unlocked: boolean
  alreadyConsumed: boolean
  record: WelcomeUnlockRecord | null
}

function validatePassTablePrefix(tablePrefix: string): string {
  if (tablePrefix === '') return ''
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tablePrefix)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid SQL tablePrefix "${tablePrefix}": must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`,
    )
  }
  return tablePrefix
}

/**
 * Builds idempotent SQL DDL statements for time-boxed one-time entitlement passes
 * (`${prefix}entitlement_passes`) and atomic first-time welcome unlocks (`${prefix}welcome_unlocks`).
 * Compatible with Cloudflare D1 / SQLite (default), PostgreSQL, and MySQL.
 */
export function buildEntitlementPassSchemaStatements(
  tablePrefix = 'aisaas_',
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const prefix = validatePassTablePrefix(tablePrefix)
  const pkType = dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT'
  const idxKeyType = dialect === 'mysql' ? 'VARCHAR(191)' : 'TEXT'
  const passTableSql =
    dialect === 'mysql'
      ? `CREATE TABLE IF NOT EXISTS ${prefix}entitlement_passes (
  pass_id ${pkType} PRIMARY KEY,
  subject_key ${idxKeyType} NOT NULL,
  plan TEXT NOT NULL,
  features_json TEXT,
  granted_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  revoked_at_ms BIGINT,
  source_order_id TEXT,
  metadata_json TEXT,
  INDEX idx_${prefix}entitlement_passes_subject (subject_key, expires_at_ms)
)`
      : `CREATE TABLE IF NOT EXISTS ${prefix}entitlement_passes (
  pass_id ${pkType} PRIMARY KEY,
  subject_key ${idxKeyType} NOT NULL,
  plan TEXT NOT NULL,
  features_json TEXT,
  granted_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  revoked_at_ms BIGINT,
  source_order_id TEXT,
  metadata_json TEXT
)`

  const welcomeTableSql = `CREATE TABLE IF NOT EXISTS ${prefix}welcome_unlocks (
  subject_key ${idxKeyType} NOT NULL,
  feature ${idxKeyType} NOT NULL,
  granted_at_ms BIGINT NOT NULL,
  consumed_at_ms BIGINT,
  resource_key TEXT,
  metadata_json TEXT,
  PRIMARY KEY (subject_key, feature)
)`

  if (dialect === 'mysql') {
    return [passTableSql, welcomeTableSql]
  }

  return [
    passTableSql,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}entitlement_passes_subject ON ${prefix}entitlement_passes (subject_key, expires_at_ms)`,
    welcomeTableSql,
  ]
}

export const ENTITLEMENT_PASSES_SQL_SCHEMA: string = buildEntitlementPassSchemaStatements('aisaas_')
  .map((stmt) => `${stmt};`)
  .join('\n\n')

function normalizeGrantPassInput(
  input: GrantEntitlementPassInput,
  now: () => number,
): EntitlementPass {
  const subjectKey = input.subjectKey.trim()
  const plan = input.plan.trim()
  if (!subjectKey) {
    throw new AisaasError('VALIDATION_ERROR', 'Entitlement pass requires a non-empty subjectKey')
  }
  if (!plan) {
    throw new AisaasError('VALIDATION_ERROR', 'Entitlement pass requires a non-empty plan')
  }
  const grantedAtMs = input.grantedAtMs ?? now()
  let expiresAtMs: number
  if (input.expiresAtMs !== undefined) {
    expiresAtMs = input.expiresAtMs
  } else if (input.durationMs !== undefined) {
    if (!Number.isFinite(input.durationMs) || input.durationMs <= 0) {
      throw new AisaasError('VALIDATION_ERROR', 'Entitlement pass durationMs must be > 0')
    }
    expiresAtMs = grantedAtMs + Math.floor(input.durationMs)
  } else {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'Entitlement pass requires either durationMs or expiresAtMs',
    )
  }
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= grantedAtMs) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      'Entitlement pass expiresAtMs must be strictly greater than grantedAtMs',
    )
  }

  const passId =
    input.passId && input.passId.trim().length > 0
      ? input.passId.trim()
      : `pass_${crypto.randomUUID().replace(/-/g, '')}`

  const features =
    input.features && input.features.length > 0
      ? Array.from(new Set(input.features.map((f) => f.trim()).filter(Boolean)))
      : undefined

  return {
    passId,
    subjectKey,
    plan,
    ...(features ? { features } : {}),
    grantedAtMs: Math.floor(grantedAtMs),
    expiresAtMs: Math.floor(expiresAtMs),
    revokedAtMs: null,
    ...(input.sourceOrderId ? { sourceOrderId: input.sourceOrderId } : {}),
    ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
  }
}

export class InMemoryEntitlementPassStore implements EntitlementPassStore {
  private readonly passes = new Map<string, EntitlementPass>()
  private readonly now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now())
  }

  async grantPass(input: GrantEntitlementPassInput): Promise<EntitlementPass> {
    const normalized = normalizeGrantPassInput(input, this.now)
    const existing = this.passes.get(normalized.passId)
    if (existing) {
      return { ...existing, ...(existing.features ? { features: [...existing.features] } : {}) }
    }
    this.passes.set(normalized.passId, normalized)
    return { ...normalized, ...(normalized.features ? { features: [...normalized.features] } : {}) }
  }

  async getActivePasses(subjectKey: string, nowMs = this.now()): Promise<EntitlementPass[]> {
    const active: EntitlementPass[] = []
    for (const pass of this.passes.values()) {
      if (
        pass.subjectKey === subjectKey &&
        (pass.revokedAtMs === null || pass.revokedAtMs === undefined) &&
        pass.expiresAtMs > nowMs
      ) {
        active.push({ ...pass, ...(pass.features ? { features: [...pass.features] } : {}) })
      }
    }
    active.sort((a, b) => b.expiresAtMs - a.expiresAtMs)
    return active
  }

  async revokePass(passId: string, nowMs = this.now()): Promise<boolean> {
    const existing = this.passes.get(passId)
    if (!existing || (existing.revokedAtMs !== null && existing.revokedAtMs !== undefined)) {
      return false
    }
    existing.revokedAtMs = Math.floor(nowMs)
    return true
  }
}

interface SqlEntitlementPassRow {
  pass_id: string
  subject_key: string
  plan: string
  features_json: string | null
  granted_at_ms: number | string
  expires_at_ms: number | string
  revoked_at_ms: number | string | null
  source_order_id: string | null
  metadata_json: string | null
}

function hydrateSqlPassRow(row: SqlEntitlementPassRow): EntitlementPass {
  let features: string[] | undefined
  if (typeof row.features_json === 'string' && row.features_json.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(row.features_json)
      if (Array.isArray(parsed)) {
        features = parsed.filter((x): x is string => typeof x === 'string')
      }
    } catch {
      features = undefined
    }
  }
  let metadata: Record<string, unknown> | undefined
  if (typeof row.metadata_json === 'string' && row.metadata_json.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(row.metadata_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>
      }
    } catch {
      metadata = undefined
    }
  }
  return {
    passId: row.pass_id,
    subjectKey: row.subject_key,
    plan: row.plan,
    ...(features && features.length > 0 ? { features } : {}),
    grantedAtMs: Number(row.granted_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
    revokedAtMs:
      row.revoked_at_ms === null || row.revoked_at_ms === undefined
        ? null
        : Number(row.revoked_at_ms),
    ...(row.source_order_id ? { sourceOrderId: row.source_order_id } : {}),
    ...(metadata ? { metadata } : {}),
  }
}

export class SqlEntitlementPassStore implements EntitlementPassStore {
  private readonly tableName: string
  private readonly dialect: SqlDialect
  private readonly now: () => number

  constructor(
    private readonly db: SqlDatabaseAdapter,
    options: { tablePrefix?: string; dialect?: SqlDialect; now?: () => number } = {},
  ) {
    const prefix = validatePassTablePrefix(options.tablePrefix ?? 'aisaas_')
    this.tableName = `${prefix}entitlement_passes`
    this.dialect = options.dialect ?? db.dialect ?? 'sqlite'
    this.now = options.now ?? (() => Date.now())
  }

  async grantPass(input: GrantEntitlementPassInput): Promise<EntitlementPass> {
    const normalized = normalizeGrantPassInput(input, this.now)
    const insertSql =
      this.dialect === 'postgres'
        ? `INSERT INTO ${this.tableName}
           (pass_id, subject_key, plan, features_json, granted_at_ms, expires_at_ms, revoked_at_ms, source_order_id, metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
           ON CONFLICT (pass_id) DO NOTHING`
        : this.dialect === 'mysql'
          ? `INSERT IGNORE INTO ${this.tableName}
             (pass_id, subject_key, plan, features_json, granted_at_ms, expires_at_ms, revoked_at_ms, source_order_id, metadata_json)
             VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`
          : `INSERT OR IGNORE INTO ${this.tableName}
             (pass_id, subject_key, plan, features_json, granted_at_ms, expires_at_ms, revoked_at_ms, source_order_id, metadata_json)
             VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`

    await this.db.run(insertSql, [
      normalized.passId,
      normalized.subjectKey,
      normalized.plan,
      normalized.features ? JSON.stringify(normalized.features) : null,
      normalized.grantedAtMs,
      normalized.expiresAtMs,
      normalized.sourceOrderId ?? null,
      normalized.metadata ? JSON.stringify(normalized.metadata) : null,
    ])

    const row = await this.db.first<SqlEntitlementPassRow>(
      `SELECT pass_id, subject_key, plan, features_json, granted_at_ms, expires_at_ms, revoked_at_ms, source_order_id, metadata_json
       FROM ${this.tableName}
       WHERE pass_id = ?`,
      [normalized.passId],
    )
    return row ? hydrateSqlPassRow(row) : normalized
  }

  async getActivePasses(subjectKey: string, nowMs = this.now()): Promise<EntitlementPass[]> {
    const rows = await this.db.query<SqlEntitlementPassRow>(
      `SELECT pass_id, subject_key, plan, features_json, granted_at_ms, expires_at_ms, revoked_at_ms, source_order_id, metadata_json
       FROM ${this.tableName}
       WHERE subject_key = ? AND revoked_at_ms IS NULL AND expires_at_ms > ?
       ORDER BY expires_at_ms DESC`,
      [subjectKey, Math.floor(nowMs)],
    )
    return rows.map(hydrateSqlPassRow)
  }

  async revokePass(passId: string, nowMs = this.now()): Promise<boolean> {
    const res = await this.db.run(
      `UPDATE ${this.tableName}
       SET revoked_at_ms = ?
       WHERE pass_id = ? AND revoked_at_ms IS NULL`,
      [Math.floor(nowMs), passId],
    )
    return res.changes > 0
  }
}

export class InMemoryWelcomeUnlockStore implements WelcomeUnlockStore {
  private readonly records = new Map<string, WelcomeUnlockRecord>()

  private key(subjectKey: string, feature: string): string {
    return `${subjectKey}\0${feature}`
  }

  async get(subjectKey: string, feature: string): Promise<WelcomeUnlockRecord | null> {
    const rec = this.records.get(this.key(subjectKey, feature))
    return rec ? { ...rec } : null
  }

  async grantIfAbsent(
    record: WelcomeUnlockRecord,
  ): Promise<{ granted: boolean; record: WelcomeUnlockRecord }> {
    const k = this.key(record.subjectKey, record.feature)
    const existing = this.records.get(k)
    if (existing) {
      return { granted: false, record: { ...existing } }
    }
    const stored: WelcomeUnlockRecord = {
      ...record,
      ...(record.metadata ? { metadata: { ...record.metadata } } : {}),
    }
    this.records.set(k, stored)
    return { granted: true, record: { ...stored } }
  }

  async consumeAtomic(
    subjectKey: string,
    feature: string,
    nowMs: number,
    resourceKey?: string,
  ): Promise<{ consumed: boolean; alreadyConsumed: boolean; record: WelcomeUnlockRecord | null }> {
    const k = this.key(subjectKey, feature)
    const existing = this.records.get(k)
    if (!existing) {
      return { consumed: false, alreadyConsumed: false, record: null }
    }
    if (existing.consumedAtMs !== null) {
      return { consumed: false, alreadyConsumed: true, record: { ...existing } }
    }
    existing.consumedAtMs = Math.floor(nowMs)
    if (resourceKey !== undefined) {
      existing.resourceKey = resourceKey
    }
    return { consumed: true, alreadyConsumed: false, record: { ...existing } }
  }
}

interface SqlWelcomeUnlockRow {
  subject_key: string
  feature: string
  granted_at_ms: number | string
  consumed_at_ms: number | string | null
  resource_key: string | null
  metadata_json: string | null
}

function hydrateSqlWelcomeUnlockRow(row: SqlWelcomeUnlockRow): WelcomeUnlockRecord {
  let metadata: Record<string, unknown> | undefined
  if (typeof row.metadata_json === 'string' && row.metadata_json.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(row.metadata_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>
      }
    } catch {
      metadata = undefined
    }
  }
  return {
    subjectKey: row.subject_key,
    feature: row.feature,
    grantedAtMs: Number(row.granted_at_ms),
    consumedAtMs:
      row.consumed_at_ms === null || row.consumed_at_ms === undefined
        ? null
        : Number(row.consumed_at_ms),
    resourceKey: row.resource_key ?? null,
    ...(metadata ? { metadata } : {}),
  }
}

export class SqlWelcomeUnlockStore implements WelcomeUnlockStore {
  private readonly tableName: string
  private readonly dialect: SqlDialect

  constructor(
    private readonly db: SqlDatabaseAdapter,
    options: { tablePrefix?: string; dialect?: SqlDialect } = {},
  ) {
    const prefix = validatePassTablePrefix(options.tablePrefix ?? 'aisaas_')
    this.tableName = `${prefix}welcome_unlocks`
    this.dialect = options.dialect ?? db.dialect ?? 'sqlite'
  }

  async get(subjectKey: string, feature: string): Promise<WelcomeUnlockRecord | null> {
    const row = await this.db.first<SqlWelcomeUnlockRow>(
      `SELECT subject_key, feature, granted_at_ms, consumed_at_ms, resource_key, metadata_json
       FROM ${this.tableName}
       WHERE subject_key = ? AND feature = ?`,
      [subjectKey, feature],
    )
    return row ? hydrateSqlWelcomeUnlockRow(row) : null
  }

  async grantIfAbsent(
    record: WelcomeUnlockRecord,
  ): Promise<{ granted: boolean; record: WelcomeUnlockRecord }> {
    const insertSql =
      this.dialect === 'postgres'
        ? `INSERT INTO ${this.tableName}
           (subject_key, feature, granted_at_ms, consumed_at_ms, resource_key, metadata_json)
           VALUES (?, ?, ?, NULL, ?, ?)
           ON CONFLICT (subject_key, feature) DO NOTHING`
        : this.dialect === 'mysql'
          ? `INSERT IGNORE INTO ${this.tableName}
             (subject_key, feature, granted_at_ms, consumed_at_ms, resource_key, metadata_json)
             VALUES (?, ?, ?, NULL, ?, ?)`
          : `INSERT OR IGNORE INTO ${this.tableName}
             (subject_key, feature, granted_at_ms, consumed_at_ms, resource_key, metadata_json)
             VALUES (?, ?, ?, NULL, ?, ?)`

    const res = await this.db.run(insertSql, [
      record.subjectKey,
      record.feature,
      Math.floor(record.grantedAtMs),
      record.resourceKey ?? null,
      record.metadata ? JSON.stringify(record.metadata) : null,
    ])
    const current = (await this.get(record.subjectKey, record.feature)) ?? record
    return { granted: res.changes > 0, record: current }
  }

  async consumeAtomic(
    subjectKey: string,
    feature: string,
    nowMs: number,
    resourceKey?: string,
  ): Promise<{ consumed: boolean; alreadyConsumed: boolean; record: WelcomeUnlockRecord | null }> {
    const res = await this.db.run(
      `UPDATE ${this.tableName}
       SET consumed_at_ms = ?, resource_key = COALESCE(?, resource_key)
       WHERE subject_key = ? AND feature = ? AND consumed_at_ms IS NULL`,
      [Math.floor(nowMs), resourceKey ?? null, subjectKey, feature],
    )
    const current = await this.get(subjectKey, feature)
    if (res.changes > 0) {
      return { consumed: true, alreadyConsumed: false, record: current }
    }
    if (!current) {
      return { consumed: false, alreadyConsumed: false, record: null }
    }
    return { consumed: false, alreadyConsumed: current.consumedAtMs !== null, record: current }
  }
}

/**
 * Idempotently grants 1 free first-time welcome unlock for `(subjectKey, feature)`.
 * Calling repeatedly (including after consumption) never re-grants an extra unlock.
 */
export async function grantWelcomeUnlock(
  store: WelcomeUnlockStore,
  input: GrantWelcomeUnlockInput,
): Promise<GrantWelcomeUnlockResult> {
  const subjectKey = input.subjectKey.trim()
  const feature = input.feature.trim()
  if (!subjectKey || !feature) {
    throw new AisaasError('VALIDATION_ERROR', 'grantWelcomeUnlock requires non-empty subjectKey and feature')
  }
  const nowMs = Math.floor(input.nowMs ?? Date.now())
  const res = await store.grantIfAbsent({
    subjectKey,
    feature,
    grantedAtMs: nowMs,
    consumedAtMs: null,
    resourceKey: null,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  })
  return {
    granted: res.granted,
    alreadyGranted: !res.granted,
    record: res.record,
  }
}

/**
 * Atomically consumes the single first-time welcome unlock for `(subjectKey, feature)`.
 * Idempotent per `subjectKey + feature`: at most one caller ever receives `unlocked: true`.
 */
export async function consumeWelcomeUnlock(
  store: WelcomeUnlockStore,
  input: ConsumeWelcomeUnlockInput,
): Promise<ConsumeWelcomeUnlockResult> {
  const subjectKey = input.subjectKey.trim()
  const feature = input.feature.trim()
  if (!subjectKey || !feature) {
    throw new AisaasError('VALIDATION_ERROR', 'consumeWelcomeUnlock requires non-empty subjectKey and feature')
  }
  const nowMs = Math.floor(input.nowMs ?? Date.now())
  const autoGrant = input.autoGrant ?? true
  if (autoGrant) {
    await store.grantIfAbsent({
      subjectKey,
      feature,
      grantedAtMs: nowMs,
      consumedAtMs: null,
      resourceKey: null,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    })
  }
  const res = await store.consumeAtomic(subjectKey, feature, nowMs, input.resourceKey)
  return {
    unlocked: res.consumed,
    alreadyConsumed: res.alreadyConsumed,
    record: res.record,
  }
}

export interface EntitlementEngineOptions {
  passStore?: EntitlementPassStore
  now?: () => number
}

export interface ResolvedEffectiveFeaturePolicy {
  policy: FeaturePlanLimit
  effectivePlan: string
  activePass?: EntitlementPass
}

function isPassStore(value: unknown): value is EntitlementPassStore {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as EntitlementPassStore).getActivePasses === 'function' &&
    typeof (value as EntitlementPassStore).grantPass === 'function'
  )
}

function isBetterFeaturePolicy(candidate: FeaturePlanLimit, current: FeaturePlanLimit): boolean {
  if (!candidate.enabled) return false
  if (!current.enabled) return true
  if (candidate.quota === undefined) return current.quota !== undefined
  if (current.quota === undefined) return false
  return candidate.quota > current.quota
}

export class EntitlementEngine {
  private readonly passStore?: EntitlementPassStore
  private readonly now: () => number

  constructor(
    private readonly plans: PlanEntitlementMatrix,
    private readonly ledger: QuotaLedger,
    private readonly rateLimiter?: DualBucketRateLimiter,
    private readonly costBreaker?: DailyCostCircuitBreaker,
    optionsOrPassStore?: EntitlementEngineOptions | EntitlementPassStore,
  ) {
    if (isPassStore(optionsOrPassStore)) {
      this.passStore = optionsOrPassStore
      this.now = () => Date.now()
    } else {
      this.passStore = optionsOrPassStore?.passStore
      this.now = optionsOrPassStore?.now ?? (() => Date.now())
    }
  }

  getFeaturePolicy(plan: string, feature: string): FeaturePlanLimit {
    const planRow = this.plans[plan] ?? this.plans.free
    return planRow?.[feature] ?? { enabled: false, quota: 0 }
  }

  /**
   * Resolves the effective feature policy by unioning/upgrading the actor's base subscription plan
   * with any active, non-revoked time-boxed one-time passes in `passStore`.
   */
  async resolveEffectiveFeaturePolicy(
    actor: Actor,
    feature: string,
    nowMs = this.now(),
  ): Promise<ResolvedEffectiveFeaturePolicy> {
    let bestPolicy: FeaturePlanLimit = { ...this.getFeaturePolicy(actor.plan, feature) }
    let effectivePlan = actor.plan
    let winningPass: EntitlementPass | undefined

    if (this.passStore) {
      const activePasses = await this.passStore.getActivePasses(actor.key, nowMs)
      for (const pass of activePasses) {
        if (pass.features && pass.features.length > 0 && !pass.features.includes(feature)) {
          continue
        }
        const passPolicy = this.getFeaturePolicy(pass.plan, feature)
        if (isBetterFeaturePolicy(passPolicy, bestPolicy)) {
          bestPolicy = { ...passPolicy }
          effectivePlan = pass.plan
          winningPass = pass
        }
      }
    }

    return {
      policy: bestPolicy,
      effectivePlan,
      ...(winningPass ? { activePass: winningPass } : {}),
    }
  }

  async require(input: EntitlementRequireInput): Promise<EntitlementLease> {
    const { policy, effectivePlan, activePass } = await this.resolveEffectiveFeaturePolicy(
      input.actor,
      input.feature,
    )
    if (!policy.enabled) {
      throw new AisaasError(
        'FORBIDDEN',
        `Plan "${effectivePlan}" does not include feature "${input.feature}"`,
        { details: { plan: effectivePlan, basePlan: input.actor.plan, feature: input.feature } },
      )
    }

    if (this.costBreaker) {
      this.costBreaker.checkAllowed(input.estimatedCostUsd ?? 0, input.globalDailyCostCapUsd)
    }

    const bucketMode = input.bucket ?? 'delivery'
    const isUnverifiedAnon =
      input.actor.kind === 'anonymous' && input.actor.cookieVerified === false
    const quotaActorKey = isUnverifiedAnon
      ? `anon:ip:${input.actor.ipPrefix}`
      : input.actor.key
    const rateKey =
      input.actor.kind === 'anonymous'
        ? isUnverifiedAnon
          ? `anon:ip:${input.actor.ipPrefix}`
          : `${input.actor.key}:${input.actor.ipPrefix}`
        : input.actor.key

    if (this.rateLimiter && bucketMode === 'attempt_and_delivery') {
      await this.rateLimiter.recordAttemptAsync(rateKey, input.feature)
    }

    const resourceKey = input.resourceKey ?? input.operationId
    if (
      this.rateLimiter &&
      !(await this.rateLimiter.checkDeliveryAllowedAsync(rateKey, input.feature, resourceKey))
    ) {
      throw new AisaasError(
        'QUOTA_EXCEEDED',
        `Delivery limit reached for feature "${input.feature}"`,
        { details: { feature: input.feature, bucket: 'delivery' } },
      )
    }

    const reserveAmount = input.reserve ?? 0
    let reservation: QuotaReservation | null = null
    if (reserveAmount > 0) {
      const existingBalance = await this.ledger.getBalance(quotaActorKey, input.feature)
      if (policy.quota !== undefined && (!existingBalance || existingBalance.limit !== policy.quota)) {
        await this.ledger.setLimit(quotaActorKey, input.feature, policy.quota)
      }
      reservation = await this.ledger.reserve({
        operationId: input.operationId,
        actorKey: quotaActorKey,
        feature: input.feature,
        amount: reserveAmount,
      })
    }

    let deduplicatedDelivery = false
    return {
      operationId: input.operationId,
      get deduplicatedDelivery() {
        return deduplicatedDelivery
      },
      reservation,
      effectivePlan,
      ...(activePass ? { activePass } : {}),
      settle: async () => {
        if (this.rateLimiter) {
          const deliveryRes = await this.rateLimiter.recordDeliveryAsync(
            rateKey,
            input.feature,
            resourceKey,
          )
          deduplicatedDelivery = deliveryRes.deduplicated
        }
        if (reservation) {
          if (deduplicatedDelivery) {
            await this.ledger.release(input.operationId, 'deduplicated_delivery')
          } else {
            await this.ledger.settle(input.operationId)
          }
        }
      },
      release: async (reason?: string) => {
        if (reservation) {
          await this.ledger.release(input.operationId, reason)
        }
      },
      markPendingReconcile: async (reason?: string) => {
        if (reservation) {
          await this.ledger.markPendingReconcile(input.operationId, reason)
        }
      },
    }
  }
}

export function defineEntitlements(plans: PlanEntitlementMatrix): Readonly<PlanEntitlementMatrix> {
  return Object.freeze(plans)
}

export {
  resolveClientEntitlementState,
  type ClientAccountEntitlementInput,
  type ClientCreditsInput,
  type ClientQuotaSnapshot,
  type ClientBucketedCredits,
  type ClientNormalizedQuota,
  type ClientEntitlementState,
} from './billing-ui.js'
