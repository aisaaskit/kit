import { AisaasError } from '@aisaaskit/core'
import {
  createCloudflareD1Adapter,
  type D1DatabaseLike,
  type SqlBatchStatement,
  type SqlDatabaseAdapter,
  type SqlDialect,
} from './adapters.js'
import {
  evaluateRefundWindowQuota,
  hasNetPaidCredits,
  type HasNetPaidCreditsOptions,
  type PaymentHistoryRecord,
} from './billing.js'
export { hasNetPaidCredits, type HasNetPaidCreditsOptions }
import type {
  CommerceAccountCreatedEvent,
  CommerceDb,
  CommerceEnv,
  CommerceHooks,
  CommercePaymentEvent,
  CommerceRefundEvent,
  ExtendAccountMeContext,
  PlanDefinition,
} from './commerce.js'

/**
 * `@aisaaskit/kit/credits` — Cloudflare D1-native, portable Hybrid Credits Ledger.
 *
 * Designed for 2025-2026 Hybrid AI SaaS billing (recurring subscription grants +
 * non-expiring top-up packs):
 * - Bucketed `credit_grants` with FIFO consumption (soonest-expiring grants first,
 *   permanent top-up packs last) and optional cycle rollover caps.
 * - Two-phase atomic `reserve` -> `commit` (exact or partial settle) / `release`
 *   with TTL orphan reclamation to prevent concurrent oversell on Workers/D1.
 * - Append-only immutable `credit_ledger` audit log (`grant`, `consume`, `expire`,
 *   `rollover_out`, `rollover_in`, `clawback`, `adjustment`).
 * - Idempotent webhook refund/chargeback clawback keyed by `eventId` + `sourceRef`.
 * - Multi-model cost multiplier & gross-margin floor helper (`calculateModelCredits`).
 * - Drop-in `createCommerceCreditsHooks()` & `composeCommerceHooks()` for `commerce.ts`.
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type CreditGrantSource =
  | 'subscription'
  | 'topup'
  | 'rollover'
  | 'promo'
  | 'welcome'
  | 'manual'

export type CreditLedgerEntryType =
  | 'grant'
  | 'consume'
  | 'expire'
  | 'rollover_out'
  | 'rollover_in'
  | 'clawback'
  | 'adjustment'

export type CreditReservationStatus = 'reserved' | 'settled' | 'released'

export interface CreditGrant {
  grantId: string
  accountId: string
  source: CreditGrantSource
  planId: string | null
  sourceRef: string | null
  initialAmount: number
  remainingAmount: number
  reservedAmount: number
  rolloverCap: number | null
  expiresAtMs: number | null
  revokedAtMs: number | null
  metadata?: Record<string, unknown>
  createdAtMs: number
}

export interface CreditAllocation {
  grantId: string
  amount: number
}

export interface CreditReservation {
  operationId: string
  accountId: string
  feature: string
  amount: number
  settledAmount: number | null
  status: CreditReservationStatus
  allocations: CreditAllocation[]
  reason?: string
  createdAtMs: number
  expiresAtMs: number
  updatedAtMs: number
}

export interface CreditLedgerEntry {
  entryId: string
  accountId: string
  grantId: string | null
  operationId: string | null
  entryType: CreditLedgerEntryType
  delta: number
  balanceAfter: number
  feature: string | null
  modelId: string | null
  costUsd: number | null
  metadata?: Record<string, unknown>
  createdAtMs: number
}

export interface CreditBalanceSnapshot {
  accountId: string
  /** Immediately spendable credits across all active, non-expired grants (`remaining - reserved`). */
  available: number
  /** Credits currently locked by in-flight pre-auth reservations. */
  reserved: number
  /** Total remaining credits across active grants (`available + reserved`). */
  totalRemaining: number
  /** Soonest expiration timestamp (epoch ms) among active expiring grants, or `null`. */
  nextExpiresAtMs: number | null
  /** Active grants in FIFO consumption order (expiring soonest first, permanent last). */
  activeGrants: CreditGrant[]
}

export interface BucketedCreditBalance {
  /** Spendable credits in expiring monthly/subscription/rollover buckets. */
  monthly_credits: number
  /** Spendable credits in permanent/one-time top-up buckets. */
  topup_credits: number
  /** Spendable credits in welcome/promo/manual bonus buckets. */
  welcome_credits: number
  /** Total immediately spendable credits across all active buckets. */
  total_available: number
  /** ISO-8601 timestamp of the soonest-expiring active monthly bucket, or `null`. */
  next_monthly_expires_at: string | null
}

export interface RefundAllocationOptions {
  /** Optional idempotency key (defaults to `refund_alloc:${reservationOrLedgerId}`). */
  refundId?: string
  /** Optional partial refund cap; when omitted, refunds all settled allocations of the target. */
  amount?: number
  reason?: string
  metadata?: Record<string, unknown>
  nowMs?: number
}

export interface RefundAllocationItem {
  grantId: string
  source: CreditGrantSource | 'unknown'
  amount: number
  reason?: 'expired' | 'revoked' | 'grant_missing'
}

export interface RefundAllocationResult {
  alreadyRefunded: boolean
  operationId: string | null
  refundedAmount: number
  discardedExpiredAmount: number
  restoredAllocations: RefundAllocationItem[]
  discardedAllocations: RefundAllocationItem[]
  balanceAfter: number
}

export interface GrantCreditsInput {
  /** Idempotent grant key (e.g. `txn_123`, `sub_123:2026-12`, `welcome:acct_1`). Defaults to UUID. */
  grantId?: string
  accountId: string
  amount: number
  source: CreditGrantSource
  planId?: string | null
  /** Order/transaction/subscription reference used for refund clawbacks. */
  sourceRef?: string | null
  /** Absolute expiry epoch ms. `null` or omitted (with no `ttlMs`) means never expires (e.g. top-up pack). */
  expiresAtMs?: number | null
  /** Relative TTL in ms from `nowMs` (ignored if `expiresAtMs` is explicitly provided). */
  ttlMs?: number | null
  /** Optional max unused credits eligible to roll over when this grant expires. */
  rolloverCap?: number | null
  metadata?: Record<string, unknown>
  nowMs?: number
}

export interface GrantCreditsResult {
  granted: boolean
  alreadyExists: boolean
  grant: CreditGrant
  balanceAfter: number
}

export interface ReserveCreditsInput {
  /** Idempotent operation key. Retrying with the same `operationId` returns the existing reservation. */
  operationId: string
  accountId: string
  feature: string
  amount: number
  ttlMs?: number
  nowMs?: number
}

export interface CommitCreditsOptions {
  /**
   * Optional actual credits to settle (`0 <= actualAmount <= reserved`).
   * Unused reserved credits (`reserved - actualAmount`) are automatically released back
   * to their source grants (returning longest-lived / permanent grants first).
   */
  actualAmount?: number
  modelId?: string | null
  costUsd?: number | null
  metadata?: Record<string, unknown>
  nowMs?: number
}

export interface CommitCreditsResult {
  reservation: CreditReservation
  settledAmount: number
  refundedReserveAmount: number
  alreadySettled: boolean
  balanceAfter: number
}

export interface ExpireGrantsOptions {
  accountId?: string
  nowMs?: number
  /** Optional default rollover ratio `(0..1]` applied when a grant has `rolloverCap > 0` or `defaultRolloverCap > 0`. */
  rolloverRatio?: number
  /** Optional fallback rollover cap for expiring subscription grants without an explicit `rolloverCap`. */
  defaultRolloverCap?: number
  /** TTL for newly minted rollover grants in ms (default: 31 days). */
  rolloverTtlMs?: number
}

export interface ExpireGrantsResult {
  expiredGrants: number
  expiredCredits: number
  rolledOverGrants: number
  rolledOverCredits: number
}

export interface CreditsMaintenanceOptions {
  nowMs?: number
  accountId?: string
  defaultRolloverCap?: number
  rolloverTtlMs?: number
  rolloverRatio?: number
}

export interface CreditsMaintenanceResult extends ExpireGrantsResult {
  reclaimedReservations: number
}

export interface EnsureIntroCreditsUnlockInput {
  accountId: string
  subscriptionId?: string | null
  periodKey?: string | null
  baseGrantId: string
  /** Optional explicit sourceRef; defaults to base grant's sourceRef, then subscriptionId. */
  sourceRef?: string | null
  /** Optional explicit planId; defaults to base grant's planId. */
  planId?: string | null
  introCredits: number
  fullCredits: number
  expiresAtMs?: number | null
  rolloverCap?: number | null
  firstPaidAtMs: number
  /** Refund-window length in days before unlocking remaining credits (default: 14). */
  introWindowDays?: number
  nowMs?: number
}

export interface EnsureIntroCreditsUnlockResult {
  unlocked: boolean
  alreadyUnlocked: boolean
  reason:
    | 'unlocked'
    | 'already_unlocked'
    | 'within_intro_window'
    | 'no_delta'
    | 'base_grant_revoked'
    | 'period_expired'
  unlockGrantId: string
  deltaCredits: number
  unlockAtMs: number
  grant?: CreditGrant
  balanceAfter?: number
}

export interface ClawbackCreditsInput {
  /** Idempotent webhook/refund event id. */
  eventId: string
  accountId: string
  /** Matches `credit_grants.source_ref` (typically `transactionId` or `orderId`). */
  sourceRef: string
  /**
   * Optional max credits to claw back (e.g. pro-rata partial refund).
   * When omitted, claws back all remaining spendable credits on matching grants.
   */
  amount?: number
  reason?: string
  metadata?: Record<string, unknown>
  nowMs?: number
}

export interface ClawbackCreditsResult {
  alreadyProcessed: boolean
  clawedBack: number
  /** Positive if user already spent more than remaining balance of the refunded grant(s). */
  unrecoveredShortfall: number
  /** Active reservation operation IDs auto-released to satisfy the refund clawback. */
  revokedReservationIds?: string[]
  /** Negative adjustment ledger entry ID recorded when an unrecovered shortfall remained. */
  negativeAdjustmentEntryId?: string | null
  affectedGrantIds: string[]
  balanceAfter: number
}

export interface ListGrantsOptions {
  sources?: readonly CreditGrantSource[]
  includeRevoked?: boolean
  includeExpired?: boolean
  nowMs?: number
  limit?: number
}

export interface ListCreditLedgerOptions {
  limit?: number
  offset?: number
  entryTypes?: readonly CreditLedgerEntryType[]
}

export interface CreditsLedgerStore {
  init(): Promise<void>
  grant(input: GrantCreditsInput): Promise<GrantCreditsResult>
  getGrant(grantId: string): Promise<CreditGrant | null>
  listGrants?(accountId: string, options?: ListGrantsOptions): Promise<CreditGrant[]>
  updateGrantMetadata?(grantId: string, patch: Record<string, unknown>): Promise<CreditGrant | null>
  getBalance(accountId: string, nowMs: number): Promise<CreditBalanceSnapshot>
  getReservation(operationId: string): Promise<CreditReservation | null>
  reserveAtomic(input: Required<ReserveCreditsInput>): Promise<CreditReservation>
  commitAtomic(
    operationId: string,
    options: CommitCreditsOptions & { nowMs: number },
  ): Promise<CommitCreditsResult>
  releaseAtomic(operationId: string, nowMs: number, reason?: string): Promise<CreditReservation>
  reclaimExpiredReservations(nowMs: number): Promise<CreditReservation[]>
  expireGrants(options: ExpireGrantsOptions & { nowMs: number }): Promise<ExpireGrantsResult>
  clawbackBySourceRef(input: ClawbackCreditsInput & { nowMs: number }): Promise<ClawbackCreditsResult>
  refundAllocationAtomic?(
    reservationOrLedgerId: string,
    options: RefundAllocationOptions & { nowMs: number },
  ): Promise<RefundAllocationResult>
  listLedger(accountId: string, options?: ListCreditLedgerOptions): Promise<CreditLedgerEntry[]>
}

// ---------------------------------------------------------------------------
// Schema DDL (SQLite / Cloudflare D1, PostgreSQL, MySQL)
// ---------------------------------------------------------------------------

function validateCreditsTablePrefix(tablePrefix: string): string {
  if (tablePrefix === '') return ''
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tablePrefix)) {
    throw new AisaasError(
      'VALIDATION_ERROR',
      `Invalid SQL tablePrefix "${tablePrefix}": must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`,
    )
  }
  return tablePrefix
}

export function buildCreditsLedgerSchemaStatements(
  tablePrefix = 'aisaas_',
  dialect: SqlDialect = 'sqlite',
): readonly string[] {
  const prefix = validateCreditsTablePrefix(tablePrefix)
  const pkType = dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT'
  const idxKeyType = dialect === 'mysql' ? 'VARCHAR(191)' : 'TEXT'

  const grantsTable =
    dialect === 'mysql'
      ? `CREATE TABLE IF NOT EXISTS ${prefix}credit_grants (
  grant_id ${pkType} PRIMARY KEY,
  account_id ${idxKeyType} NOT NULL,
  source VARCHAR(64) NOT NULL,
  plan_id VARCHAR(128),
  source_ref ${idxKeyType},
  initial_amount INTEGER NOT NULL,
  remaining_amount INTEGER NOT NULL,
  reserved_amount INTEGER NOT NULL DEFAULT 0,
  rollover_cap INTEGER,
  expires_at_ms BIGINT,
  revoked_at_ms BIGINT,
  metadata_json TEXT,
  created_at_ms BIGINT NOT NULL,
  INDEX idx_${prefix}credit_grants_account (account_id, expires_at_ms, created_at_ms),
  INDEX idx_${prefix}credit_grants_source_ref (account_id, source_ref)
)`
      : `CREATE TABLE IF NOT EXISTS ${prefix}credit_grants (
  grant_id ${pkType} PRIMARY KEY,
  account_id ${idxKeyType} NOT NULL,
  source TEXT NOT NULL,
  plan_id TEXT,
  source_ref ${idxKeyType},
  initial_amount INTEGER NOT NULL,
  remaining_amount INTEGER NOT NULL,
  reserved_amount INTEGER NOT NULL DEFAULT 0,
  rollover_cap INTEGER,
  expires_at_ms BIGINT,
  revoked_at_ms BIGINT,
  metadata_json TEXT,
  created_at_ms BIGINT NOT NULL
)`

  const reservationsTable =
    dialect === 'mysql'
      ? `CREATE TABLE IF NOT EXISTS ${prefix}credit_reservations (
  operation_id ${pkType} PRIMARY KEY,
  account_id ${idxKeyType} NOT NULL,
  feature VARCHAR(128) NOT NULL,
  amount INTEGER NOT NULL,
  settled_amount INTEGER,
  status VARCHAR(32) NOT NULL,
  allocations_json TEXT NOT NULL,
  reason TEXT,
  created_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  INDEX idx_${prefix}credit_res_expiry (status, expires_at_ms)
)`
      : `CREATE TABLE IF NOT EXISTS ${prefix}credit_reservations (
  operation_id ${pkType} PRIMARY KEY,
  account_id ${idxKeyType} NOT NULL,
  feature TEXT NOT NULL,
  amount INTEGER NOT NULL,
  settled_amount INTEGER,
  status TEXT NOT NULL,
  allocations_json TEXT NOT NULL,
  reason TEXT,
  created_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
)`

  const ledgerTable =
    dialect === 'mysql'
      ? `CREATE TABLE IF NOT EXISTS ${prefix}credit_ledger (
  entry_id ${pkType} PRIMARY KEY,
  account_id ${idxKeyType} NOT NULL,
  grant_id ${idxKeyType},
  operation_id ${idxKeyType},
  entry_type VARCHAR(32) NOT NULL,
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  feature VARCHAR(128),
  model_id VARCHAR(128),
  cost_usd DOUBLE,
  metadata_json TEXT,
  created_at_ms BIGINT NOT NULL,
  INDEX idx_${prefix}credit_ledger_account (account_id, created_at_ms)
)`
      : `CREATE TABLE IF NOT EXISTS ${prefix}credit_ledger (
  entry_id ${pkType} PRIMARY KEY,
  account_id ${idxKeyType} NOT NULL,
  grant_id ${idxKeyType},
  operation_id ${idxKeyType},
  entry_type TEXT NOT NULL,
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  feature TEXT,
  model_id TEXT,
  cost_usd REAL,
  metadata_json TEXT,
  created_at_ms BIGINT NOT NULL
)`

  if (dialect === 'mysql') {
    return [grantsTable, reservationsTable, ledgerTable]
  }

  return [
    grantsTable,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}credit_grants_account ON ${prefix}credit_grants (account_id, expires_at_ms, created_at_ms)`,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}credit_grants_source_ref ON ${prefix}credit_grants (account_id, source_ref)`,
    reservationsTable,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}credit_res_expiry ON ${prefix}credit_reservations (status, expires_at_ms)`,
    ledgerTable,
    `CREATE INDEX IF NOT EXISTS idx_${prefix}credit_ledger_account ON ${prefix}credit_ledger (account_id, created_at_ms DESC)`,
  ]
}

export const CREDITS_LEDGER_SQL_SCHEMA: string = buildCreditsLedgerSchemaStatements('aisaas_')
  .map((stmt) => `${stmt};`)
  .join('\n\n')

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_RESERVATION_TTL_MS = 5 * 60 * 1000
const DEFAULT_ROLLOVER_TTL_MS = 31 * DAY_MS

function assertPositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new AisaasError('VALIDATION_ERROR', `${name} must be a positive integer`)
  }
  return value
}

function assertNonEmptyString(value: string, name: string): string {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new AisaasError('VALIDATION_ERROR', `${name} must be a non-empty string`)
  }
  return trimmed
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (!raw || !raw.trim()) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // ignore corrupted metadata
  }
  return undefined
}

function parseAllocations(raw: string): CreditAllocation[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is { grantId: string; amount: number } =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as { grantId?: unknown }).grantId === 'string' &&
          typeof (item as { amount?: unknown }).amount === 'number' &&
          (item as { amount: number }).amount > 0,
      )
      .map((item) => ({ grantId: item.grantId, amount: Math.floor(item.amount) }))
  } catch {
    return []
  }
}

function compareGrantsFifo(a: CreditGrant, b: CreditGrant): number {
  const aHasExp = a.expiresAtMs !== null
  const bHasExp = b.expiresAtMs !== null
  if (aHasExp && !bHasExp) return -1
  if (!aHasExp && bHasExp) return 1
  if (aHasExp && bHasExp && a.expiresAtMs !== b.expiresAtMs) {
    return a.expiresAtMs! - b.expiresAtMs!
  }
  if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs
  return a.grantId.localeCompare(b.grantId)
}

function isGrantActive(grant: CreditGrant, nowMs: number): boolean {
  if (grant.revokedAtMs !== null) return false
  if (grant.remainingAmount <= 0) return false
  if (grant.expiresAtMs !== null && grant.expiresAtMs <= nowMs) return false
  return true
}

function summarizeBalance(
  accountId: string,
  grants: CreditGrant[],
  nowMs: number,
): CreditBalanceSnapshot {
  const active = grants.filter((g) => isGrantActive(g, nowMs)).sort(compareGrantsFifo)
  let available = 0
  let reserved = 0
  let totalRemaining = 0
  let nextExpiresAtMs: number | null = null

  for (const g of active) {
    const spendable = Math.max(0, g.remainingAmount - g.reservedAmount)
    available += spendable
    reserved += Math.max(0, g.reservedAmount)
    totalRemaining += Math.max(0, g.remainingAmount)
    if (g.expiresAtMs !== null && spendable > 0) {
      if (nextExpiresAtMs === null || g.expiresAtMs < nextExpiresAtMs) {
        nextExpiresAtMs = g.expiresAtMs
      }
    }
  }

  return {
    accountId,
    available,
    reserved,
    totalRemaining,
    nextExpiresAtMs,
    activeGrants: active,
  }
}

function summarizeBucketedBalance(snapshot: CreditBalanceSnapshot): BucketedCreditBalance {
  let monthlyCredits = 0
  let topupCredits = 0
  let welcomeCredits = 0
  let nextMonthlyExpiresMs: number | null = null

  for (const grant of snapshot.activeGrants) {
    const spendable = Math.max(0, grant.remainingAmount - grant.reservedAmount)
    if (spendable <= 0) continue
    if (grant.source === 'subscription' || grant.source === 'rollover') {
      monthlyCredits += spendable
      if (grant.expiresAtMs !== null) {
        if (nextMonthlyExpiresMs === null || grant.expiresAtMs < nextMonthlyExpiresMs) {
          nextMonthlyExpiresMs = grant.expiresAtMs
        }
      }
    } else if (grant.source === 'topup') {
      topupCredits += spendable
    } else {
      welcomeCredits += spendable
    }
  }

  return {
    monthly_credits: monthlyCredits,
    topup_credits: topupCredits,
    welcome_credits: welcomeCredits,
    total_available: snapshot.available,
    next_monthly_expires_at:
      nextMonthlyExpiresMs !== null ? new Date(nextMonthlyExpiresMs).toISOString() : null,
  }
}

function selectReverseRefundAllocations(
  consumed: readonly CreditAllocation[],
  capAmount?: number,
): CreditAllocation[] {
  const reversed = [...consumed].reverse()
  if (capAmount === undefined) return reversed
  let remaining = Math.max(0, Math.floor(capAmount))
  const selected: CreditAllocation[] = []
  for (const item of reversed) {
    if (remaining <= 0) break
    const take = Math.min(item.amount, remaining)
    if (take > 0) {
      selected.push({ grantId: item.grantId, amount: take })
      remaining -= take
    }
  }
  return selected
}

/**
 * Computes per-grant settled vs released amounts for a commit.
 * Allocations are stored in FIFO order (earliest expiring first), so consuming
 * `settledTotal` from the front ensures any unused reservation is returned to the
 * longest-lived / permanent grants first.
 */
function splitCommitAllocations(
  allocations: readonly CreditAllocation[],
  settledTotal: number,
): Array<{ grantId: string; reserved: number; settled: number; released: number }> {
  let remainingToSettle = settledTotal
  return allocations.map((alloc) => {
    const settled = Math.min(alloc.amount, remainingToSettle)
    remainingToSettle -= settled
    return {
      grantId: alloc.grantId,
      reserved: alloc.amount,
      settled,
      released: alloc.amount - settled,
    }
  })
}

function normalizeGrantInput(input: GrantCreditsInput): {
  grantId: string
  accountId: string
  amount: number
  source: CreditGrantSource
  planId: string | null
  sourceRef: string | null
  rolloverCap: number | null
  expiresAtMs: number | null
  metadata?: Record<string, unknown>
  nowMs: number
} {
  const accountId = assertNonEmptyString(input.accountId, 'accountId')
  const amount = assertPositiveInt(input.amount, 'amount')
  const nowMs = Math.floor(input.nowMs ?? Date.now())
  const grantId =
    input.grantId && input.grantId.trim().length > 0
      ? input.grantId.trim()
      : `cgr_${crypto.randomUUID().replace(/-/g, '')}`

  let expiresAtMs: number | null = null
  if (input.expiresAtMs !== undefined) {
    if (input.expiresAtMs !== null) {
      if (!Number.isFinite(input.expiresAtMs) || input.expiresAtMs <= nowMs) {
        throw new AisaasError('VALIDATION_ERROR', 'expiresAtMs must be greater than nowMs')
      }
      expiresAtMs = Math.floor(input.expiresAtMs)
    }
  } else if (input.ttlMs !== undefined && input.ttlMs !== null) {
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
      throw new AisaasError('VALIDATION_ERROR', 'ttlMs must be > 0')
    }
    expiresAtMs = nowMs + Math.floor(input.ttlMs)
  }

  let rolloverCap: number | null = null
  if (input.rolloverCap !== undefined && input.rolloverCap !== null) {
    if (!Number.isInteger(input.rolloverCap) || input.rolloverCap < 0) {
      throw new AisaasError('VALIDATION_ERROR', 'rolloverCap must be a non-negative integer')
    }
    rolloverCap = input.rolloverCap
  }

  return {
    grantId,
    accountId,
    amount,
    source: input.source,
    planId: input.planId?.trim() || null,
    sourceRef: input.sourceRef?.trim() || null,
    rolloverCap,
    expiresAtMs,
    ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
    nowMs,
  }
}

export type CreditsSqlBackend = SqlDatabaseAdapter | D1DatabaseLike | CommerceDb

function isSqlDatabaseAdapter(backend: CreditsSqlBackend): backend is SqlDatabaseAdapter {
  return (
    typeof (backend as SqlDatabaseAdapter).query === 'function' &&
    typeof (backend as SqlDatabaseAdapter).first === 'function' &&
    typeof (backend as SqlDatabaseAdapter).run === 'function'
  )
}

function adaptCreditsSqlBackend(backend: CreditsSqlBackend): SqlDatabaseAdapter {
  if (isSqlDatabaseAdapter(backend)) return backend
  return createCloudflareD1Adapter(backend as unknown as D1DatabaseLike)
}

// ---------------------------------------------------------------------------
// SqlCreditsLedgerStore (Cloudflare D1 / SQLite / Postgres / MySQL)
// ---------------------------------------------------------------------------

interface SqlGrantRow {
  grant_id: string
  account_id: string
  source: CreditGrantSource
  plan_id: string | null
  source_ref: string | null
  initial_amount: number | string
  remaining_amount: number | string
  reserved_amount: number | string
  rollover_cap: number | string | null
  expires_at_ms: number | string | null
  revoked_at_ms: number | string | null
  metadata_json: string | null
  created_at_ms: number | string
}

interface SqlReservationRow {
  operation_id: string
  account_id: string
  feature: string
  amount: number | string
  settled_amount: number | string | null
  status: CreditReservationStatus
  allocations_json: string
  reason: string | null
  created_at_ms: number | string
  expires_at_ms: number | string
  updated_at_ms: number | string
}

interface SqlLedgerRow {
  entry_id: string
  account_id: string
  grant_id: string | null
  operation_id: string | null
  entry_type: CreditLedgerEntryType
  delta: number | string
  balance_after: number | string
  feature: string | null
  model_id: string | null
  cost_usd: number | string | null
  metadata_json: string | null
  created_at_ms: number | string
}

function hydrateGrant(row: SqlGrantRow): CreditGrant {
  const metadata = parseJsonObject(row.metadata_json)
  return {
    grantId: row.grant_id,
    accountId: row.account_id,
    source: row.source,
    planId: row.plan_id ?? null,
    sourceRef: row.source_ref ?? null,
    initialAmount: Number(row.initial_amount),
    remainingAmount: Number(row.remaining_amount),
    reservedAmount: Number(row.reserved_amount),
    rolloverCap:
      row.rollover_cap === null || row.rollover_cap === undefined
        ? null
        : Number(row.rollover_cap),
    expiresAtMs:
      row.expires_at_ms === null || row.expires_at_ms === undefined
        ? null
        : Number(row.expires_at_ms),
    revokedAtMs:
      row.revoked_at_ms === null || row.revoked_at_ms === undefined
        ? null
        : Number(row.revoked_at_ms),
    ...(metadata ? { metadata } : {}),
    createdAtMs: Number(row.created_at_ms),
  }
}

function hydrateReservation(row: SqlReservationRow): CreditReservation {
  return {
    operationId: row.operation_id,
    accountId: row.account_id,
    feature: row.feature,
    amount: Number(row.amount),
    settledAmount:
      row.settled_amount === null || row.settled_amount === undefined
        ? null
        : Number(row.settled_amount),
    status: row.status,
    allocations: parseAllocations(row.allocations_json),
    ...(row.reason ? { reason: row.reason } : {}),
    createdAtMs: Number(row.created_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  }
}

function hydrateLedgerEntry(row: SqlLedgerRow): CreditLedgerEntry {
  const metadata = parseJsonObject(row.metadata_json)
  return {
    entryId: row.entry_id,
    accountId: row.account_id,
    grantId: row.grant_id ?? null,
    operationId: row.operation_id ?? null,
    entryType: row.entry_type,
    delta: Number(row.delta),
    balanceAfter: Number(row.balance_after),
    feature: row.feature ?? null,
    modelId: row.model_id ?? null,
    costUsd:
      row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
    ...(metadata ? { metadata } : {}),
    createdAtMs: Number(row.created_at_ms),
  }
}

const ensuredCreditsSchemaDbs = new WeakSet<object>()

export interface SqlCreditsLedgerOptions {
  tablePrefix?: string
  dialect?: SqlDialect
}

function assertMatchingExistingReservation(
  existing: CreditReservation,
  input: Required<ReserveCreditsInput>,
): CreditReservation {
  if (existing.accountId !== input.accountId) {
    throw new AisaasError(
      'FORBIDDEN',
      `Credit reservation "${input.operationId}" belongs to a different account`,
      {
        status: 403,
        details: {
          code: 'OPERATION_ID_CONFLICT',
          operationId: input.operationId,
          reason: 'account_mismatch',
        },
      },
    )
  }
  if (existing.amount !== input.amount) {
    throw new AisaasError(
      'IDEMPOTENCY_CONFLICT',
      `Credit reservation "${input.operationId}" already exists with amount=${existing.amount} (requested=${input.amount})`,
      {
        details: {
          code: 'OPERATION_ID_CONFLICT',
          operationId: input.operationId,
          reason: 'amount_mismatch',
          existingAmount: existing.amount,
          requestedAmount: input.amount,
        },
      },
    )
  }
  if (existing.feature !== input.feature) {
    throw new AisaasError(
      'IDEMPOTENCY_CONFLICT',
      `Credit reservation "${input.operationId}" already exists for feature="${existing.feature}" (requested="${input.feature}")`,
      {
        details: {
          code: 'OPERATION_ID_CONFLICT',
          operationId: input.operationId,
          reason: 'feature_mismatch',
          existingFeature: existing.feature,
          requestedFeature: input.feature,
        },
      },
    )
  }
  if (existing.status !== 'reserved') {
    throw new AisaasError(
      'IDEMPOTENCY_CONFLICT',
      `Credit reservation "${input.operationId}" is already ${existing.status} and cannot be re-reserved`,
      {
        details: {
          code: 'OPERATION_ID_CONFLICT',
          operationId: input.operationId,
          reason: 'status_not_reserved',
          status: existing.status,
        },
      },
    )
  }
  return existing
}

export class SqlCreditsLedgerStore implements CreditsLedgerStore {
  private readonly db: SqlDatabaseAdapter
  private readonly rawBackend: object
  private readonly prefix: string
  private readonly dialect: SqlDialect
  private readonly grantsTable: string
  private readonly reservationsTable: string
  private readonly ledgerTable: string

  constructor(backend: CreditsSqlBackend, options: SqlCreditsLedgerOptions = {}) {
    this.rawBackend = backend as object
    this.db = adaptCreditsSqlBackend(backend)
    this.prefix = validateCreditsTablePrefix(options.tablePrefix ?? 'aisaas_')
    this.dialect = options.dialect ?? this.db.dialect ?? 'sqlite'
    this.grantsTable = `${this.prefix}credit_grants`
    this.reservationsTable = `${this.prefix}credit_reservations`
    this.ledgerTable = `${this.prefix}credit_ledger`
  }

  private conditionalInsertReservationSql(extraGrantCount: number): string {
    const columns =
      'operation_id, account_id, feature, amount, settled_amount, status, allocations_json, reason, created_at_ms, expires_at_ms, updated_at_ms'
    const head =
      this.dialect === 'postgres'
        ? `INSERT INTO ${this.reservationsTable} (${columns})`
        : this.dialect === 'mysql'
          ? `INSERT IGNORE INTO ${this.reservationsTable} (${columns})`
          : `INSERT OR IGNORE INTO ${this.reservationsTable} (${columns})`
    const extraClauses = Array.from(
      { length: extraGrantCount },
      () => `AND EXISTS (
          SELECT 1 FROM ${this.grantsTable}
          WHERE grant_id = ?
            AND revoked_at_ms IS NULL
            AND (expires_at_ms IS NULL OR expires_at_ms > ?)
            AND (remaining_amount - reserved_amount) >= ?
        )`,
    ).join('\n        ')
    const tail = this.dialect === 'postgres' ? '\n      ON CONFLICT (operation_id) DO NOTHING' : ''
    return `${head}
      SELECT ?, ?, ?, ?, NULL, 'reserved', ?, ?, ?, ?, ?
      FROM ${this.grantsTable}
      WHERE grant_id = ?
        AND revoked_at_ms IS NULL
        AND (expires_at_ms IS NULL OR expires_at_ms > ?)
        AND (remaining_amount - reserved_amount) >= ?
        ${extraClauses}${tail}`
  }

  private insertIgnoreSql(table: string, columns: string): string {
    const placeholders = columns
      .split(',')
      .map(() => '?')
      .join(', ')
    if (this.dialect === 'postgres') {
      return `INSERT INTO ${table} (${columns}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`
    }
    if (this.dialect === 'mysql') {
      return `INSERT IGNORE INTO ${table} (${columns}) VALUES (${placeholders})`
    }
    return `INSERT OR IGNORE INTO ${table} (${columns}) VALUES (${placeholders})`
  }

  private async runStatements(statements: readonly SqlBatchStatement[]): Promise<void> {
    if (statements.length === 0) return
    if (typeof this.db.batch === 'function') {
      await this.db.batch(statements)
      return
    }
    for (const stmt of statements) {
      await this.db.run(stmt.sql, stmt.params ?? [])
    }
  }

  async init(): Promise<void> {
    if (ensuredCreditsSchemaDbs.has(this.rawBackend)) return
    const stmts = buildCreditsLedgerSchemaStatements(this.prefix, this.dialect)
    for (const sql of stmts) {
      await this.db.run(sql)
    }
    ensuredCreditsSchemaDbs.add(this.rawBackend)
  }

  async getGrant(grantId: string): Promise<CreditGrant | null> {
    const row = await this.db.first<SqlGrantRow>(
      `SELECT * FROM ${this.grantsTable} WHERE grant_id = ?`,
      [grantId],
    )
    return row ? hydrateGrant(row) : null
  }

  async listGrants(accountId: string, options: ListGrantsOptions = {}): Promise<CreditGrant[]> {
    const clauses = ['account_id = ?']
    const params: unknown[] = [accountId]
    if (!options.includeRevoked) {
      clauses.push('revoked_at_ms IS NULL')
    }
    if (!options.includeExpired && options.nowMs !== undefined) {
      clauses.push('(expires_at_ms IS NULL OR expires_at_ms > ?)')
      params.push(Math.floor(options.nowMs))
    }
    if (options.sources && options.sources.length > 0) {
      clauses.push(`source IN (${options.sources.map(() => '?').join(', ')})`)
      params.push(...options.sources)
    }
    const limitSql =
      options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
        ? ` LIMIT ${Math.floor(options.limit)}`
        : ''
    const rows = await this.db.query<SqlGrantRow>(
      `SELECT * FROM ${this.grantsTable}
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at_ms ASC, grant_id ASC${limitSql}`,
      params,
    )
    return rows.map(hydrateGrant)
  }

  async updateGrantMetadata(
    grantId: string,
    patch: Record<string, unknown>,
  ): Promise<CreditGrant | null> {
    const current = await this.getGrant(grantId)
    if (!current) return null
    const merged = {
      ...(current.metadata ?? {}),
      ...patch,
    }
    await this.db.run(
      `UPDATE ${this.grantsTable} SET metadata_json = ? WHERE grant_id = ?`,
      [JSON.stringify(merged), grantId],
    )
    return this.getGrant(grantId)
  }

  async getBalance(accountId: string, nowMs: number): Promise<CreditBalanceSnapshot> {
    const rows = await this.db.query<SqlGrantRow>(
      `SELECT * FROM ${this.grantsTable}
       WHERE account_id = ? AND revoked_at_ms IS NULL AND remaining_amount > 0
         AND (expires_at_ms IS NULL OR expires_at_ms > ?)
       ORDER BY CASE WHEN expires_at_ms IS NULL THEN 1 ELSE 0 END ASC,
                expires_at_ms ASC,
                created_at_ms ASC,
                grant_id ASC`,
      [accountId, Math.floor(nowMs)],
    )
    return summarizeBalance(accountId, rows.map(hydrateGrant), Math.floor(nowMs))
  }

  async getReservation(operationId: string): Promise<CreditReservation | null> {
    const row = await this.db.first<SqlReservationRow>(
      `SELECT * FROM ${this.reservationsTable} WHERE operation_id = ?`,
      [operationId],
    )
    return row ? hydrateReservation(row) : null
  }

  async grant(input: GrantCreditsInput): Promise<GrantCreditsResult> {
    const n = normalizeGrantInput(input)
    const insertRes = await this.db.run(
      this.insertIgnoreSql(
        this.grantsTable,
        'grant_id, account_id, source, plan_id, source_ref, initial_amount, remaining_amount, reserved_amount, rollover_cap, expires_at_ms, revoked_at_ms, metadata_json, created_at_ms',
      ),
      [
        n.grantId,
        n.accountId,
        n.source,
        n.planId,
        n.sourceRef,
        n.amount,
        n.amount,
        0,
        n.rolloverCap,
        n.expiresAtMs,
        null,
        JSON.stringify(n.metadata ?? {}),
        n.nowMs,
      ],
    )

    const balance = await this.getBalance(n.accountId, n.nowMs)
    const grantRow = (await this.getGrant(n.grantId))!

    if (insertRes.changes === 0) {
      return {
        granted: false,
        alreadyExists: true,
        grant: grantRow,
        balanceAfter: balance.available,
      }
    }

    await this.db.run(
      this.insertIgnoreSql(
        this.ledgerTable,
        'entry_id, account_id, grant_id, operation_id, entry_type, delta, balance_after, feature, model_id, cost_usd, metadata_json, created_at_ms',
      ),
      [
        `grant:${n.grantId}`,
        n.accountId,
        n.grantId,
        null,
        'grant',
        n.amount,
        balance.available,
        null,
        null,
        null,
        JSON.stringify({
          source: n.source,
          ...(n.planId ? { planId: n.planId } : {}),
          ...(n.sourceRef ? { sourceRef: n.sourceRef } : {}),
          ...(n.metadata ?? {}),
        }),
        n.nowMs,
      ],
    )

    return {
      granted: true,
      alreadyExists: false,
      grant: grantRow,
      balanceAfter: balance.available,
    }
  }

  private async rollbackAllocations(allocations: readonly CreditAllocation[]): Promise<void> {
    if (allocations.length === 0) return
    const stmts: SqlBatchStatement[] = allocations.map((a) => ({
      sql: `UPDATE ${this.grantsTable}
            SET reserved_amount = CASE WHEN reserved_amount >= ? THEN reserved_amount - ? ELSE 0 END
            WHERE grant_id = ?`,
      params: [a.amount, a.amount, a.grantId],
    }))
    await this.runStatements(stmts)
  }

  async reserveAtomic(input: Required<ReserveCreditsInput>): Promise<CreditReservation> {
    const existing = await this.getReservation(input.operationId)
    if (existing) return assertMatchingExistingReservation(existing, input)

    const nowMs = Math.floor(input.nowMs)
    const expiresAtMs = nowMs + Math.floor(input.ttlMs)
    const maxAttempts = 3

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const balance = await this.getBalance(input.accountId, nowMs)
      if (balance.available < input.amount) {
        throw new AisaasError(
          'QUOTA_EXCEEDED',
          `Insufficient credits for account "${input.accountId}" on feature "${input.feature}" (available=${balance.available}, requested=${input.amount})`,
          {
            details: {
              code: 'INSUFFICIENT_CREDITS',
              accountId: input.accountId,
              feature: input.feature,
              available: balance.available,
              requested: input.amount,
            },
          },
        )
      }

      let remainingNeeded = input.amount
      const planned: CreditAllocation[] = []
      for (const grant of balance.activeGrants) {
        if (remainingNeeded <= 0) break
        const spendable = grant.remainingAmount - grant.reservedAmount
        if (spendable <= 0) continue
        const take = Math.min(spendable, remainingNeeded)
        planned.push({ grantId: grant.grantId, amount: take })
        remainingNeeded -= take
      }

      if (remainingNeeded > 0) {
        continue
      }

      if (typeof this.db.batch === 'function') {
        const claimToken = `__claim:${crypto.randomUUID()}`
        const needsRowLock = this.dialect === 'postgres' || this.dialect === 'mysql'
        const sortedGrantIds = needsRowLock
          ? [...new Set(planned.map((p) => p.grantId))].sort()
          : []
        const firstAlloc = planned[0]!
        const extraAllocs = planned.slice(1)
        const insertConditionParams: unknown[] = [
          firstAlloc.grantId,
          nowMs,
          firstAlloc.amount,
        ]
        for (const extra of extraAllocs) {
          insertConditionParams.push(extra.grantId, nowMs, extra.amount)
        }

        const batchStmts: SqlBatchStatement[] = [
          ...(needsRowLock
            ? [
                {
                  sql: `SELECT grant_id FROM ${this.grantsTable} WHERE grant_id IN (${sortedGrantIds.map(() => '?').join(', ')}) ORDER BY grant_id ASC FOR UPDATE`,
                  params: sortedGrantIds,
                },
              ]
            : []),
          {
            sql: this.conditionalInsertReservationSql(extraAllocs.length),
            params: [
              input.operationId,
              input.accountId,
              input.feature,
              input.amount,
              JSON.stringify(planned),
              claimToken,
              nowMs,
              expiresAtMs,
              nowMs,
              ...insertConditionParams,
            ],
          },
          ...planned.map((alloc) => ({
            sql: `UPDATE ${this.grantsTable}
                  SET reserved_amount = reserved_amount + ?
                  WHERE grant_id = ?
                    AND revoked_at_ms IS NULL
                    AND (expires_at_ms IS NULL OR expires_at_ms > ?)
                    AND (remaining_amount - reserved_amount) >= ?
                    AND EXISTS (
                      SELECT 1 FROM ${this.reservationsTable}
                      WHERE operation_id = ? AND reason = ?
                    )`,
            params: [
              alloc.amount,
              alloc.grantId,
              nowMs,
              alloc.amount,
              input.operationId,
              claimToken,
            ],
          })),
          {
            sql: `UPDATE ${this.reservationsTable}
                  SET reason = NULL
                  WHERE operation_id = ? AND reason = ?`,
            params: [input.operationId, claimToken],
          },
        ]

        const results = await this.db.batch(batchStmts)
        const offset = needsRowLock ? 1 : 0
        const insertRes = results[offset]
        const grantResults = results.slice(offset + 1, offset + 1 + planned.length)
        const acquiredInBatch = planned.filter((_, idx) => (grantResults[idx]?.changes ?? 0) > 0)

        if (!insertRes || insertRes.changes === 0 || acquiredInBatch.length < planned.length) {
          if (insertRes && insertRes.changes > 0) {
            await this.db.run(
              `DELETE FROM ${this.reservationsTable} WHERE operation_id = ? AND status = 'reserved'`,
              [input.operationId],
            )
          }
          if (acquiredInBatch.length > 0) {
            await this.rollbackAllocations(acquiredInBatch)
          }
          const raced = await this.getReservation(input.operationId)
          if (raced) return assertMatchingExistingReservation(raced, input)
          continue
        }

        return {
          operationId: input.operationId,
          accountId: input.accountId,
          feature: input.feature,
          amount: input.amount,
          settledAmount: null,
          status: 'reserved',
          allocations: planned,
          createdAtMs: nowMs,
          expiresAtMs,
          updatedAtMs: nowMs,
        }
      }

      const acquired: CreditAllocation[] = []
      let raceConflict = false

      for (const alloc of planned) {
        const upd = await this.db.run(
          `UPDATE ${this.grantsTable}
           SET reserved_amount = reserved_amount + ?
           WHERE grant_id = ?
             AND revoked_at_ms IS NULL
             AND (expires_at_ms IS NULL OR expires_at_ms > ?)
             AND (remaining_amount - reserved_amount) >= ?`,
          [alloc.amount, alloc.grantId, nowMs, alloc.amount],
        )

        if (upd.changes === 0) {
          raceConflict = true
          break
        }
        acquired.push(alloc)
      }

      if (raceConflict) {
        await this.rollbackAllocations(acquired)
        continue
      }

      try {
        const insertRes = await this.db.run(
          this.insertIgnoreSql(
            this.reservationsTable,
            'operation_id, account_id, feature, amount, settled_amount, status, allocations_json, reason, created_at_ms, expires_at_ms, updated_at_ms',
          ),
          [
            input.operationId,
            input.accountId,
            input.feature,
            input.amount,
            null,
            'reserved',
            JSON.stringify(acquired),
            null,
            nowMs,
            expiresAtMs,
            nowMs,
          ],
        )

        if (insertRes.changes === 0) {
          // Concurrent caller already won operationId; rollback our duplicate hold and return theirs
          await this.rollbackAllocations(acquired)
          const raced = await this.getReservation(input.operationId)
          if (raced) return assertMatchingExistingReservation(raced, input)
        }

        return {
          operationId: input.operationId,
          accountId: input.accountId,
          feature: input.feature,
          amount: input.amount,
          settledAmount: null,
          status: 'reserved',
          allocations: acquired,
          createdAtMs: nowMs,
          expiresAtMs,
          updatedAtMs: nowMs,
        }
      } catch (err) {
        await this.rollbackAllocations(acquired)
        const raced = await this.getReservation(input.operationId)
        if (raced) return assertMatchingExistingReservation(raced, input)
        throw err
      }
    }

    const latest = await this.getBalance(input.accountId, nowMs)
    throw new AisaasError(
      'QUOTA_EXCEEDED',
      `Insufficient credits for account "${input.accountId}" after concurrent contention (available=${latest.available}, requested=${input.amount})`,
      {
        details: {
          code: 'INSUFFICIENT_CREDITS',
          accountId: input.accountId,
          feature: input.feature,
          available: latest.available,
          requested: input.amount,
        },
      },
    )
  }

  async commitAtomic(
    operationId: string,
    options: CommitCreditsOptions & { nowMs: number },
  ): Promise<CommitCreditsResult> {
    const current = await this.getReservation(operationId)
    if (!current) {
      throw new AisaasError('NOT_FOUND', `Credit reservation "${operationId}" not found`)
    }
    const nowMs = Math.floor(options.nowMs)

    if (current.status === 'settled') {
      const bal = await this.getBalance(current.accountId, nowMs)
      const settled = current.settledAmount ?? current.amount
      return {
        reservation: current,
        settledAmount: settled,
        refundedReserveAmount: Math.max(0, current.amount - settled),
        alreadySettled: true,
        balanceAfter: bal.available,
      }
    }
    if (current.status === 'released') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Cannot commit credit reservation "${operationId}" because it was already released`,
      )
    }

    const settledAmount =
      options.actualAmount !== undefined ? Math.floor(options.actualAmount) : current.amount
    if (!Number.isInteger(settledAmount) || settledAmount < 0 || settledAmount > current.amount) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `actualAmount (${settledAmount}) must be an integer between 0 and reserved amount (${current.amount})`,
      )
    }

    const split = splitCommitAllocations(current.allocations, settledAmount)
    if (typeof this.db.batch === 'function') {
      const batchStmts: SqlBatchStatement[] = [
        ...split.map((part) => ({
          sql: `UPDATE ${this.grantsTable}
                SET reserved_amount = CASE WHEN reserved_amount >= ? THEN reserved_amount - ? ELSE 0 END,
                    remaining_amount = CASE WHEN remaining_amount >= ? THEN remaining_amount - ? ELSE 0 END
                WHERE grant_id = ?
                  AND EXISTS (
                    SELECT 1 FROM ${this.reservationsTable}
                    WHERE operation_id = ? AND status = 'reserved'
                  )`,
          params: [
            part.reserved,
            part.reserved,
            part.settled,
            part.settled,
            part.grantId,
            operationId,
          ],
        })),
        {
          sql: `UPDATE ${this.reservationsTable}
                SET status = 'settled', settled_amount = ?, updated_at_ms = ?
                WHERE operation_id = ? AND status = 'reserved'`,
          params: [settledAmount, nowMs, operationId],
        },
      ]
      const batchRes = await this.db.batch(batchStmts)
      const transitionRes = batchRes[split.length]
      if (!transitionRes || transitionRes.changes === 0) {
        const latest = await this.getReservation(operationId)
        if (!latest || latest.status !== 'settled') {
          throw new AisaasError(
            'VALIDATION_ERROR',
            `Cannot commit credit reservation "${operationId}" because its status is "${latest?.status ?? 'missing'}" (expected "reserved" or "settled")`,
          )
        }
        const bal = await this.getBalance(current.accountId, nowMs)
        const s = latest.settledAmount ?? latest.amount
        return {
          reservation: latest,
          settledAmount: s,
          refundedReserveAmount: Math.max(0, latest.amount - s),
          alreadySettled: true,
          balanceAfter: bal.available,
        }
      }
    } else {
      const transition = await this.db.run(
        `UPDATE ${this.reservationsTable}
         SET status = 'settled', settled_amount = ?, updated_at_ms = ?
         WHERE operation_id = ? AND status = 'reserved'`,
        [settledAmount, nowMs, operationId],
      )

      if (transition.changes === 0) {
        const latest = await this.getReservation(operationId)
        if (!latest || latest.status !== 'settled') {
          throw new AisaasError(
            'VALIDATION_ERROR',
            `Cannot commit credit reservation "${operationId}" because its status is "${latest?.status ?? 'missing'}" (expected "reserved" or "settled")`,
          )
        }
        const bal = await this.getBalance(current.accountId, nowMs)
        const s = latest.settledAmount ?? latest.amount
        return {
          reservation: latest,
          settledAmount: s,
          refundedReserveAmount: Math.max(0, latest.amount - s),
          alreadySettled: true,
          balanceAfter: bal.available,
        }
      }

      const updateStmts: SqlBatchStatement[] = split.map((part) => ({
        sql: `UPDATE ${this.grantsTable}
              SET reserved_amount = CASE WHEN reserved_amount >= ? THEN reserved_amount - ? ELSE 0 END,
                  remaining_amount = CASE WHEN remaining_amount >= ? THEN remaining_amount - ? ELSE 0 END
              WHERE grant_id = ?`,
        params: [part.reserved, part.reserved, part.settled, part.settled, part.grantId],
      }))
      await this.runStatements(updateStmts)
    }

    const bal = await this.getBalance(current.accountId, nowMs)
    if (settledAmount > 0) {
      await this.db.run(
        this.insertIgnoreSql(
          this.ledgerTable,
          'entry_id, account_id, grant_id, operation_id, entry_type, delta, balance_after, feature, model_id, cost_usd, metadata_json, created_at_ms',
        ),
        [
          `consume:${operationId}`,
          current.accountId,
          split.find((p) => p.settled > 0)?.grantId ?? null,
          operationId,
          'consume',
          -settledAmount,
          bal.available,
          current.feature,
          options.modelId ?? null,
          options.costUsd ?? null,
          JSON.stringify({
            reservedAmount: current.amount,
            settledAmount,
            refundedReserveAmount: current.amount - settledAmount,
            allocations: split.filter((p) => p.settled > 0).map((p) => ({ grantId: p.grantId, amount: p.settled })),
            ...(options.metadata ?? {}),
          }),
          nowMs,
        ],
      )
    }

    const updated = (await this.getReservation(operationId))!
    return {
      reservation: updated,
      settledAmount,
      refundedReserveAmount: current.amount - settledAmount,
      alreadySettled: false,
      balanceAfter: bal.available,
    }
  }

  async releaseAtomic(
    operationId: string,
    nowMs: number,
    reason?: string,
  ): Promise<CreditReservation> {
    const current = await this.getReservation(operationId)
    if (!current) {
      throw new AisaasError('NOT_FOUND', `Credit reservation "${operationId}" not found`)
    }
    if (current.status === 'released' || current.status === 'settled') {
      return current
    }

    if (typeof this.db.batch === 'function') {
      const releaseStmts: SqlBatchStatement[] = [
        ...current.allocations.map((a) => ({
          sql: `UPDATE ${this.grantsTable}
                SET reserved_amount = CASE WHEN reserved_amount >= ? THEN reserved_amount - ? ELSE 0 END
                WHERE grant_id = ?
                  AND EXISTS (
                    SELECT 1 FROM ${this.reservationsTable}
                    WHERE operation_id = ? AND status = 'reserved'
                  )`,
          params: [a.amount, a.amount, a.grantId, operationId],
        })),
        {
          sql: `UPDATE ${this.reservationsTable}
                SET status = 'released', reason = COALESCE(?, reason), updated_at_ms = ?
                WHERE operation_id = ? AND status = 'reserved'`,
          params: [reason ?? null, Math.floor(nowMs), operationId],
        },
      ]
      await this.db.batch(releaseStmts)
      return (await this.getReservation(operationId))!
    }

    const res = await this.db.run(
      `UPDATE ${this.reservationsTable}
       SET status = 'released', reason = COALESCE(?, reason), updated_at_ms = ?
       WHERE operation_id = ? AND status = 'reserved'`,
      [reason ?? null, Math.floor(nowMs), operationId],
    )
    if (res.changes > 0) {
      await this.rollbackAllocations(current.allocations)
    }
    return (await this.getReservation(operationId))!
  }

  async reclaimExpiredReservations(nowMs: number): Promise<CreditReservation[]> {
    const ts = Math.floor(nowMs)
    const rows = await this.db.query<{ operation_id: string }>(
      `SELECT operation_id FROM ${this.reservationsTable}
       WHERE status = 'reserved' AND expires_at_ms <= ?`,
      [ts],
    )
    const reclaimed: CreditReservation[] = []
    for (const row of rows) {
      reclaimed.push(await this.releaseAtomic(row.operation_id, ts, 'reservation_ttl_expired'))
    }
    return reclaimed
  }

  async expireGrants(options: ExpireGrantsOptions & { nowMs: number }): Promise<ExpireGrantsResult> {
    const nowMs = Math.floor(options.nowMs)
    const ratio = options.rolloverRatio !== undefined ? Math.max(0, Math.min(1, options.rolloverRatio)) : 1
    const rolloverTtlMs = options.rolloverTtlMs ?? DEFAULT_ROLLOVER_TTL_MS

    const rows = options.accountId
      ? await this.db.query<SqlGrantRow>(
          `SELECT * FROM ${this.grantsTable}
           WHERE account_id = ? AND revoked_at_ms IS NULL AND remaining_amount > 0
             AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?`,
          [options.accountId, nowMs],
        )
      : await this.db.query<SqlGrantRow>(
          `SELECT * FROM ${this.grantsTable}
           WHERE revoked_at_ms IS NULL AND remaining_amount > 0
             AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?`,
          [nowMs],
        )

    let expiredGrants = 0
    let expiredCredits = 0
    let rolledOverGrants = 0
    let rolledOverCredits = 0

    for (const row of rows) {
      const g = hydrateGrant(row)
      const unused = Math.max(0, g.remainingAmount - g.reservedAmount)
      if (unused <= 0) continue

      const upd = await this.db.run(
        `UPDATE ${this.grantsTable}
         SET remaining_amount = remaining_amount - ?
         WHERE grant_id = ?
           AND remaining_amount >= ?
           AND (remaining_amount - reserved_amount) >= ?`,
        [unused, g.grantId, unused, unused],
      )
      if (upd.changes === 0) continue

      const cap =
        g.rolloverCap !== null
          ? g.rolloverCap
          : g.source === 'subscription' && options.defaultRolloverCap !== undefined
            ? options.defaultRolloverCap
            : 0
      const rolloverAmount = cap > 0 ? Math.min(cap, Math.floor(unused * ratio)) : 0
      const trulyExpired = unused - rolloverAmount

      expiredGrants += 1
      expiredCredits += trulyExpired

      const balBeforeRollover = await this.getBalance(g.accountId, nowMs)

      if (trulyExpired > 0) {
        await this.db.run(
          this.insertIgnoreSql(
            this.ledgerTable,
            'entry_id, account_id, grant_id, operation_id, entry_type, delta, balance_after, feature, model_id, cost_usd, metadata_json, created_at_ms',
          ),
          [
            `expire:${g.grantId}`,
            g.accountId,
            g.grantId,
            null,
            'expire',
            -trulyExpired,
            balBeforeRollover.available,
            null,
            null,
            null,
            JSON.stringify({ source: g.source, expiredAtMs: g.expiresAtMs }),
            nowMs,
          ],
        )
      }

      if (rolloverAmount > 0) {
        const rolloverGrantId = `rollover:${g.grantId}`
        await this.db.run(
          this.insertIgnoreSql(
            this.ledgerTable,
            'entry_id, account_id, grant_id, operation_id, entry_type, delta, balance_after, feature, model_id, cost_usd, metadata_json, created_at_ms',
          ),
          [
            `rollover_out:${g.grantId}`,
            g.accountId,
            g.grantId,
            null,
            'rollover_out',
            -rolloverAmount,
            balBeforeRollover.available,
            null,
            null,
            null,
            JSON.stringify({ targetGrantId: rolloverGrantId }),
            nowMs,
          ],
        )

        const insertRollover = await this.db.run(
          this.insertIgnoreSql(
            this.grantsTable,
            'grant_id, account_id, source, plan_id, source_ref, initial_amount, remaining_amount, reserved_amount, rollover_cap, expires_at_ms, revoked_at_ms, metadata_json, created_at_ms',
          ),
          [
            rolloverGrantId,
            g.accountId,
            'rollover',
            g.planId,
            g.grantId,
            rolloverAmount,
            rolloverAmount,
            0,
            0,
            nowMs + rolloverTtlMs,
            null,
            JSON.stringify({ rolledFromGrantId: g.grantId }),
            nowMs,
          ],
        )
        if (insertRollover.changes > 0) {
          const balAfter = await this.getBalance(g.accountId, nowMs)
          await this.db.run(
            this.insertIgnoreSql(
              this.ledgerTable,
              'entry_id, account_id, grant_id, operation_id, entry_type, delta, balance_after, feature, model_id, cost_usd, metadata_json, created_at_ms',
            ),
            [
              `rollover_in:${g.grantId}`,
              g.accountId,
              rolloverGrantId,
              null,
              'rollover_in',
              rolloverAmount,
              balAfter.available,
              null,
              null,
              null,
              JSON.stringify({ rolledFromGrantId: g.grantId }),
              nowMs,
            ],
          )
          rolledOverGrants += 1
          rolledOverCredits += rolloverAmount
        }
      }
    }

    return {
      expiredGrants,
      expiredCredits,
      rolledOverGrants,
      rolledOverCredits,
    }
  }

  async clawbackBySourceRef(
    input: ClawbackCreditsInput & { nowMs: number },
  ): Promise<ClawbackCreditsResult> {
    const eventId = assertNonEmptyString(input.eventId, 'eventId')
    const accountId = assertNonEmptyString(input.accountId, 'accountId')
    const sourceRef = assertNonEmptyString(input.sourceRef, 'sourceRef')
    const nowMs = Math.floor(input.nowMs)
    const entryId = `clawback:${eventId}`

    // Atomically claim the idempotent clawback ledger entry BEFORE mutating grants
    // so concurrent webhook deliveries for the same eventId cannot double-clawback.
    const claimRes = await this.db.run(
      this.insertIgnoreSql(
        this.ledgerTable,
        'entry_id, account_id, grant_id, operation_id, entry_type, delta, balance_after, feature, model_id, cost_usd, metadata_json, created_at_ms',
      ),
      [
        entryId,
        accountId,
        null,
        null,
        'clawback',
        0,
        0,
        null,
        null,
        null,
        JSON.stringify({
          status: 'in_progress',
          sourceRef,
          ...(input.reason ? { reason: input.reason } : {}),
        }),
        nowMs,
      ],
    )
    if (claimRes.changes === 0) {
      const existing = await this.db.first<SqlLedgerRow>(
        `SELECT * FROM ${this.ledgerTable} WHERE entry_id = ?`,
        [entryId],
      )
      const meta = parseJsonObject(existing?.metadata_json)
      const bal = await this.getBalance(accountId, nowMs)
      return {
        alreadyProcessed: true,
        clawedBack: existing ? Math.abs(Number(existing.delta)) : 0,
        unrecoveredShortfall: Number(meta?.unrecoveredShortfall ?? 0),
        affectedGrantIds: Array.isArray(meta?.affectedGrantIds)
          ? (meta.affectedGrantIds as string[])
          : [],
        balanceAfter: bal.available,
      }
    }

    let clawedBack = 0
    let targetAmount = 0
    const affectedGrantIds: string[] = []
    const revokedReservationIds: string[] = []
    try {
      const rows = await this.db.query<SqlGrantRow>(
        `SELECT * FROM ${this.grantsTable}
         WHERE account_id = ? AND source_ref = ? AND revoked_at_ms IS NULL
         ORDER BY created_at_ms DESC`,
        [accountId, sourceRef],
      )
      let grants = rows.map(hydrateGrant)
      const totalInitial = grants.reduce((sum, g) => sum + g.initialAmount, 0)
      targetAmount =
        input.amount !== undefined
          ? Math.max(0, Math.floor(input.amount))
          : totalInitial

      // If available spendable balance on matching grants is insufficient because credits are locked
      // in unsettled `reserved` holds, revoke those active holds first so clawback recovers them!
      const initialSpendable = grants.reduce(
        (sum, g) => sum + Math.max(0, g.remainingAmount - g.reservedAmount),
        0,
      )
      if (initialSpendable < targetAmount && grants.some((g) => g.reservedAmount > 0)) {
        const targetGrantIdSet = new Set(grants.map((g) => g.grantId))
        const activeResRows = await this.db.query<SqlReservationRow>(
          `SELECT * FROM ${this.reservationsTable}
           WHERE account_id = ? AND status = 'reserved'
           ORDER BY created_at_ms DESC`,
          [accountId],
        )
        for (const rRow of activeResRows) {
          const resObj = hydrateReservation(rRow)
          if (resObj.allocations.some((a) => targetGrantIdSet.has(a.grantId))) {
            await this.releaseAtomic(resObj.operationId, nowMs, 'revoked_by_refund_clawback')
            revokedReservationIds.push(resObj.operationId)
          }
        }
        if (revokedReservationIds.length > 0) {
          const refreshedRows = await this.db.query<SqlGrantRow>(
            `SELECT * FROM ${this.grantsTable}
             WHERE account_id = ? AND source_ref = ? AND revoked_at_ms IS NULL
             ORDER BY created_at_ms DESC`,
            [accountId, sourceRef],
          )
          grants = refreshedRows.map(hydrateGrant)
        }
      }

      let remainingToClaw = targetAmount

      for (const g of grants) {
        if (remainingToClaw <= 0) break
        const spendable = Math.max(0, g.remainingAmount - g.reservedAmount)
        const take = Math.min(spendable, remainingToClaw)
        const isFullGrantRevoke = input.amount === undefined

        if (take > 0) {
          const upd = await this.db.run(
            `UPDATE ${this.grantsTable}
             SET remaining_amount = remaining_amount - ?,
                 revoked_at_ms = CASE WHEN ? = 1 THEN ? ELSE revoked_at_ms END
             WHERE grant_id = ? AND (remaining_amount - reserved_amount) >= ?`,
            [take, isFullGrantRevoke ? 1 : 0, nowMs, g.grantId, take],
          )
          if (upd.changes > 0) {
            clawedBack += take
            remainingToClaw -= take
            affectedGrantIds.push(g.grantId)
          }
        } else if (isFullGrantRevoke) {
          await this.db.run(
            `UPDATE ${this.grantsTable} SET revoked_at_ms = ? WHERE grant_id = ? AND revoked_at_ms IS NULL`,
            [nowMs, g.grantId],
          )
          affectedGrantIds.push(g.grantId)
        }
      }
    } catch (err) {
      if (clawedBack === 0 && affectedGrantIds.length === 0) {
        try {
          await this.db.run(`DELETE FROM ${this.ledgerTable} WHERE entry_id = ?`, [entryId])
        } catch {
          // best-effort cleanup of unclaimed placeholder
        }
      }
      throw err
    }

    const unrecoveredShortfall = Math.max(0, targetAmount - clawedBack)
    const bal = await this.getBalance(accountId, nowMs)
    const negativeAdjustmentEntryId =
      unrecoveredShortfall > 0 ? `clawback_shortfall:${eventId}` : null

    await this.db.run(
      `UPDATE ${this.ledgerTable}
       SET grant_id = ?, delta = ?, balance_after = ?, metadata_json = ?
       WHERE entry_id = ?`,
      [
        affectedGrantIds[0] ?? null,
        -clawedBack,
        bal.available,
        JSON.stringify({
          sourceRef,
          targetAmount,
          clawedBack,
          unrecoveredShortfall,
          ...(revokedReservationIds.length > 0 ? { revokedReservationIds } : {}),
          ...(negativeAdjustmentEntryId ? { negativeAdjustmentEntryId } : {}),
          affectedGrantIds,
          ...(input.reason ? { reason: input.reason } : {}),
          ...(input.metadata ?? {}),
        }),
        entryId,
      ],
    )

    if (negativeAdjustmentEntryId) {
      await this.db.run(
        this.insertIgnoreSql(
          this.ledgerTable,
          'entry_id, account_id, grant_id, operation_id, entry_type, delta, balance_after, feature, model_id, cost_usd, metadata_json, created_at_ms',
        ),
        [
          negativeAdjustmentEntryId,
          accountId,
          affectedGrantIds[0] ?? null,
          null,
          'adjustment',
          -unrecoveredShortfall,
          bal.available - unrecoveredShortfall,
          null,
          null,
          null,
          JSON.stringify({
            kind: 'clawback_shortfall_debt',
            clawbackEventId: eventId,
            sourceRef,
            unrecoveredShortfall,
            ...(input.reason ? { reason: input.reason } : {}),
          }),
          nowMs,
        ],
      )
    }

    return {
      alreadyProcessed: false,
      clawedBack,
      unrecoveredShortfall,
      ...(revokedReservationIds.length > 0 ? { revokedReservationIds } : {}),
      ...(negativeAdjustmentEntryId ? { negativeAdjustmentEntryId } : {}),
      affectedGrantIds,
      balanceAfter: bal.available,
    }
  }

  async refundAllocationAtomic(
    reservationOrLedgerId: string,
    options: RefundAllocationOptions & { nowMs: number },
  ): Promise<RefundAllocationResult> {
    await this.init()
    const targetId = assertNonEmptyString(reservationOrLedgerId, 'reservationOrLedgerId')
    const nowMs = Math.floor(options.nowMs)
    const refundKey = options.refundId?.trim() || `refund_alloc:${targetId}`
    if (options.amount !== undefined) {
      assertPositiveInt(options.amount, 'amount')
    }

    let accountId: string | null = null
    let operationId: string | null = null
    let consumedAllocations: CreditAllocation[] = []

    const res = await this.getReservation(targetId)
    if (res) {
      if (res.status !== 'settled' || (res.settledAmount ?? 0) <= 0) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Reservation "${targetId}" is not settled with consumed credits (status=${res.status})`,
        )
      }
      accountId = res.accountId
      operationId = res.operationId
      consumedAllocations = splitCommitAllocations(res.allocations, res.settledAmount ?? res.amount)
        .filter((a) => a.settled > 0)
        .map((a) => ({ grantId: a.grantId, amount: a.settled }))
    } else {
      const ledgerRow = await this.db.first<SqlLedgerRow>(
        `SELECT * FROM ${this.ledgerTable} WHERE entry_id = ?`,
        [targetId],
      )
      if (!ledgerRow) {
        throw new AisaasError(
          'NOT_FOUND',
          `No credit reservation or consume ledger entry found for "${targetId}"`,
        )
      }
      const entry = hydrateLedgerEntry(ledgerRow)
      if (entry.entryType !== 'consume' || entry.delta >= 0) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Ledger entry "${targetId}" is not a consume debit (entryType=${entry.entryType})`,
        )
      }
      accountId = entry.accountId
      operationId = entry.operationId
      if (entry.grantId) {
        consumedAllocations = [{ grantId: entry.grantId, amount: Math.abs(entry.delta) }]
      } else if (entry.operationId) {
        const linkedRes = await this.getReservation(entry.operationId)
        if (linkedRes && linkedRes.status === 'settled') {
          consumedAllocations = splitCommitAllocations(
            linkedRes.allocations,
            linkedRes.settledAmount ?? linkedRes.amount,
          )
            .filter((a) => a.settled > 0)
            .map((a) => ({ grantId: a.grantId, amount: a.settled }))
        }
      }
    }

    if (!accountId || consumedAllocations.length === 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Unable to resolve source bucket allocations for "${targetId}"`,
      )
    }

    const priorEntry = await this.db.first<SqlLedgerRow>(
      `SELECT * FROM ${this.ledgerTable} WHERE entry_id = ? OR entry_id = ? LIMIT 1`,
      [`${refundKey}:0`, `${refundKey}:audit`],
    )
    if (priorEntry) {
      const bal = await this.getBalance(accountId, nowMs)
      return {
        alreadyRefunded: true,
        operationId,
        refundedAmount: 0,
        discardedExpiredAmount: 0,
        restoredAllocations: [],
        discardedAllocations: [],
        balanceAfter: bal.available,
      }
    }

    const targets = selectReverseRefundAllocations(consumedAllocations, options.amount)
    const restoredAllocations: RefundAllocationItem[] = []
    const discardedAllocations: RefundAllocationItem[] = []
    let refundedAmount = 0
    let discardedExpiredAmount = 0

    for (let i = 0; i < targets.length; i += 1) {
      const item = targets[i]!
      const grant = await this.getGrant(item.grantId)
      if (!grant) {
        discardedAllocations.push({
          grantId: item.grantId,
          source: 'unknown',
          amount: item.amount,
          reason: 'grant_missing',
        })
        continue
      }
      if (grant.revokedAtMs !== null) {
        discardedAllocations.push({
          grantId: grant.grantId,
          source: grant.source,
          amount: item.amount,
          reason: 'revoked',
        })
        continue
      }
      // Hard redline: expired buckets MUST be discarded, never laundered into permanent top-up credits.
      if (grant.expiresAtMs !== null && grant.expiresAtMs <= nowMs) {
        discardedExpiredAmount += item.amount
        discardedAllocations.push({
          grantId: grant.grantId,
          source: grant.source,
          amount: item.amount,
          reason: 'expired',
        })
        continue
      }

      const maxRestorable = Math.max(0, grant.initialAmount - grant.remainingAmount)
      const restorePart = Math.min(item.amount, maxRestorable)
      if (restorePart <= 0) continue

      await this.db.run(
        `UPDATE ${this.grantsTable}
         SET remaining_amount = remaining_amount + ?
         WHERE grant_id = ?
           AND revoked_at_ms IS NULL
           AND (expires_at_ms IS NULL OR expires_at_ms > ?)`,
        [restorePart, grant.grantId, nowMs],
      )
      refundedAmount += restorePart
      restoredAllocations.push({
        grantId: grant.grantId,
        source: grant.source,
        amount: restorePart,
      })
      const curBal = await this.getBalance(accountId, nowMs)
      await this.db.run(
        this.insertIgnoreSql(
          this.ledgerTable,
          'entry_id, account_id, grant_id, operation_id, entry_type, delta, balance_after, feature, model_id, cost_usd, metadata_json, created_at_ms',
        ),
        [
          `${refundKey}:${i}`,
          accountId,
          grant.grantId,
          operationId,
          'adjustment',
          restorePart,
          curBal.available,
          null,
          null,
          null,
          JSON.stringify({
            kind: 'refund_allocation',
            refundKey,
            targetId,
            sourceBucket: grant.source,
            ...(options.reason ? { reason: options.reason } : {}),
            ...(options.metadata ? { metadata: options.metadata } : {}),
          }),
          nowMs,
        ],
      )
    }

    const finalBal = await this.getBalance(accountId, nowMs)
    if (restoredAllocations.length === 0) {
      await this.db.run(
        this.insertIgnoreSql(
          this.ledgerTable,
          'entry_id, account_id, grant_id, operation_id, entry_type, delta, balance_after, feature, model_id, cost_usd, metadata_json, created_at_ms',
        ),
        [
          `${refundKey}:audit`,
          accountId,
          discardedAllocations[0]?.grantId ?? null,
          operationId,
          'adjustment',
          0,
          finalBal.available,
          null,
          null,
          null,
          JSON.stringify({
            kind: 'refund_allocation_discarded',
            refundKey,
            targetId,
            discardedExpiredAmount,
            discardedAllocations,
            ...(options.reason ? { reason: options.reason } : {}),
          }),
          nowMs,
        ],
      )
    }

    return {
      alreadyRefunded: false,
      operationId,
      refundedAmount,
      discardedExpiredAmount,
      restoredAllocations,
      discardedAllocations,
      balanceAfter: finalBal.available,
    }
  }

  async listLedger(
    accountId: string,
    options: ListCreditLedgerOptions = {},
  ): Promise<CreditLedgerEntry[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    const types = options.entryTypes?.filter(Boolean) ?? []

    if (types.length > 0) {
      const ph = types.map(() => '?').join(', ')
      const rows = await this.db.query<SqlLedgerRow>(
        `SELECT * FROM ${this.ledgerTable}
         WHERE account_id = ? AND entry_type IN (${ph})
         ORDER BY created_at_ms DESC, entry_id DESC
         LIMIT ? OFFSET ?`,
        [accountId, ...types, limit, offset],
      )
      return rows.map(hydrateLedgerEntry)
    }

    const rows = await this.db.query<SqlLedgerRow>(
      `SELECT * FROM ${this.ledgerTable}
       WHERE account_id = ?
       ORDER BY created_at_ms DESC, entry_id DESC
       LIMIT ? OFFSET ?`,
      [accountId, limit, offset],
    )
    return rows.map(hydrateLedgerEntry)
  }
}

export function createSqlCreditsLedgerStore(
  backend: CreditsSqlBackend,
  options?: SqlCreditsLedgerOptions,
): SqlCreditsLedgerStore {
  return new SqlCreditsLedgerStore(backend, options)
}

// ---------------------------------------------------------------------------
// InMemoryCreditsLedgerStore (Zero-setup unit test & local dev store)
// ---------------------------------------------------------------------------

export class InMemoryCreditsLedgerStore implements CreditsLedgerStore {
  private readonly grants = new Map<string, CreditGrant>()
  private readonly reservations = new Map<string, CreditReservation>()
  private readonly ledger = new Map<string, CreditLedgerEntry>()

  async init(): Promise<void> {
    // no-op
  }

  async getGrant(grantId: string): Promise<CreditGrant | null> {
    const g = this.grants.get(grantId)
    return g ? { ...g } : null
  }

  async listGrants(accountId: string, options: ListGrantsOptions = {}): Promise<CreditGrant[]> {
    const srcSet = options.sources?.length ? new Set(options.sources) : null
    const nowMs = options.nowMs !== undefined ? Math.floor(options.nowMs) : undefined
    const out: CreditGrant[] = []
    for (const g of this.grants.values()) {
      if (g.accountId !== accountId) continue
      if (!options.includeRevoked && g.revokedAtMs !== null) continue
      if (
        !options.includeExpired &&
        nowMs !== undefined &&
        g.expiresAtMs !== null &&
        g.expiresAtMs <= nowMs
      ) {
        continue
      }
      if (srcSet && !srcSet.has(g.source)) continue
      out.push({ ...g, ...(g.metadata ? { metadata: { ...g.metadata } } : {}) })
    }
    out.sort((a, b) =>
      a.createdAtMs !== b.createdAtMs
        ? a.createdAtMs - b.createdAtMs
        : a.grantId.localeCompare(b.grantId),
    )
    if (options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0) {
      return out.slice(0, Math.floor(options.limit))
    }
    return out
  }

  async updateGrantMetadata(
    grantId: string,
    patch: Record<string, unknown>,
  ): Promise<CreditGrant | null> {
    const existing = this.grants.get(grantId)
    if (!existing) return null
    existing.metadata = {
      ...(existing.metadata ?? {}),
      ...patch,
    }
    return { ...existing, metadata: { ...existing.metadata } }
  }

  private getBalanceSync(accountId: string, nowMs: number): CreditBalanceSnapshot {
    const mine: CreditGrant[] = []
    for (const g of this.grants.values()) {
      if (g.accountId === accountId) mine.push({ ...g })
    }
    return summarizeBalance(accountId, mine, Math.floor(nowMs))
  }

  async getBalance(accountId: string, nowMs: number): Promise<CreditBalanceSnapshot> {
    return this.getBalanceSync(accountId, nowMs)
  }

  async getReservation(operationId: string): Promise<CreditReservation | null> {
    const r = this.reservations.get(operationId)
    return r ? { ...r, allocations: r.allocations.map((a) => ({ ...a })) } : null
  }

  async grant(input: GrantCreditsInput): Promise<GrantCreditsResult> {
    const n = normalizeGrantInput(input)
    const existing = this.grants.get(n.grantId)
    if (existing) {
      const bal = this.getBalanceSync(n.accountId, n.nowMs)
      return {
        granted: false,
        alreadyExists: true,
        grant: { ...existing },
        balanceAfter: bal.available,
      }
    }

    const record: CreditGrant = {
      grantId: n.grantId,
      accountId: n.accountId,
      source: n.source,
      planId: n.planId,
      sourceRef: n.sourceRef,
      initialAmount: n.amount,
      remainingAmount: n.amount,
      reservedAmount: 0,
      rolloverCap: n.rolloverCap,
      expiresAtMs: n.expiresAtMs,
      revokedAtMs: null,
      ...(n.metadata ? { metadata: { ...n.metadata } } : {}),
      createdAtMs: n.nowMs,
    }
    this.grants.set(record.grantId, record)
    const bal = this.getBalanceSync(n.accountId, n.nowMs)
    this.ledger.set(`grant:${record.grantId}`, {
      entryId: `grant:${record.grantId}`,
      accountId: n.accountId,
      grantId: record.grantId,
      operationId: null,
      entryType: 'grant',
      delta: n.amount,
      balanceAfter: bal.available,
      feature: null,
      modelId: null,
      costUsd: null,
      metadata: {
        source: n.source,
        ...(n.planId ? { planId: n.planId } : {}),
        ...(n.sourceRef ? { sourceRef: n.sourceRef } : {}),
        ...(n.metadata ?? {}),
      },
      createdAtMs: n.nowMs,
    })

    return {
      granted: true,
      alreadyExists: false,
      grant: { ...record },
      balanceAfter: bal.available,
    }
  }

  async reserveAtomic(input: Required<ReserveCreditsInput>): Promise<CreditReservation> {
    const existing = this.reservations.get(input.operationId)
    if (existing) {
      const validated = assertMatchingExistingReservation(existing, input)
      return { ...validated, allocations: validated.allocations.map((a) => ({ ...a })) }
    }

    const nowMs = Math.floor(input.nowMs)
    // Synchronous check + mutate guarantees zero race window across concurrent Promise.all callers
    const bal = this.getBalanceSync(input.accountId, nowMs)
    if (bal.available < input.amount) {
      throw new AisaasError(
        'QUOTA_EXCEEDED',
        `Insufficient credits for account "${input.accountId}" on feature "${input.feature}" (available=${bal.available}, requested=${input.amount})`,
        {
          details: {
            code: 'INSUFFICIENT_CREDITS',
            accountId: input.accountId,
            feature: input.feature,
            available: bal.available,
            requested: input.amount,
          },
        },
      )
    }

    let needed = input.amount
    const allocations: CreditAllocation[] = []
    for (const active of bal.activeGrants) {
      if (needed <= 0) break
      const live = this.grants.get(active.grantId)!
      const spendable = live.remainingAmount - live.reservedAmount
      if (spendable <= 0) continue
      const take = Math.min(spendable, needed)
      live.reservedAmount += take
      allocations.push({ grantId: live.grantId, amount: take })
      needed -= take
    }

    const reservation: CreditReservation = {
      operationId: input.operationId,
      accountId: input.accountId,
      feature: input.feature,
      amount: input.amount,
      settledAmount: null,
      status: 'reserved',
      allocations,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + Math.floor(input.ttlMs),
      updatedAtMs: nowMs,
    }
    this.reservations.set(reservation.operationId, reservation)
    return { ...reservation, allocations: allocations.map((a) => ({ ...a })) }
  }

  async commitAtomic(
    operationId: string,
    options: CommitCreditsOptions & { nowMs: number },
  ): Promise<CommitCreditsResult> {
    const r = this.reservations.get(operationId)
    if (!r) {
      throw new AisaasError('NOT_FOUND', `Credit reservation "${operationId}" not found`)
    }
    const nowMs = Math.floor(options.nowMs)
    if (r.status === 'settled') {
      const bal = await this.getBalance(r.accountId, nowMs)
      const s = r.settledAmount ?? r.amount
      return {
        reservation: { ...r, allocations: r.allocations.map((a) => ({ ...a })) },
        settledAmount: s,
        refundedReserveAmount: Math.max(0, r.amount - s),
        alreadySettled: true,
        balanceAfter: bal.available,
      }
    }
    if (r.status === 'released') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Cannot commit credit reservation "${operationId}" because it was already released`,
      )
    }

    const settledAmount =
      options.actualAmount !== undefined ? Math.floor(options.actualAmount) : r.amount
    if (!Number.isInteger(settledAmount) || settledAmount < 0 || settledAmount > r.amount) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `actualAmount (${settledAmount}) must be an integer between 0 and reserved amount (${r.amount})`,
      )
    }

    const split = splitCommitAllocations(r.allocations, settledAmount)
    for (const part of split) {
      const g = this.grants.get(part.grantId)
      if (!g) continue
      g.reservedAmount = Math.max(0, g.reservedAmount - part.reserved)
      g.remainingAmount = Math.max(0, g.remainingAmount - part.settled)
    }

    r.status = 'settled'
    r.settledAmount = settledAmount
    r.updatedAtMs = nowMs

    const bal = await this.getBalance(r.accountId, nowMs)
    if (settledAmount > 0) {
      this.ledger.set(`consume:${operationId}`, {
        entryId: `consume:${operationId}`,
        accountId: r.accountId,
        grantId: split.find((p) => p.settled > 0)?.grantId ?? null,
        operationId,
        entryType: 'consume',
        delta: -settledAmount,
        balanceAfter: bal.available,
        feature: r.feature,
        modelId: options.modelId ?? null,
        costUsd: options.costUsd ?? null,
        metadata: {
          reservedAmount: r.amount,
          settledAmount,
          refundedReserveAmount: r.amount - settledAmount,
          ...(options.metadata ?? {}),
        },
        createdAtMs: nowMs,
      })
    }

    return {
      reservation: { ...r, allocations: r.allocations.map((a) => ({ ...a })) },
      settledAmount,
      refundedReserveAmount: r.amount - settledAmount,
      alreadySettled: false,
      balanceAfter: bal.available,
    }
  }

  async releaseAtomic(
    operationId: string,
    nowMs: number,
    reason?: string,
  ): Promise<CreditReservation> {
    const r = this.reservations.get(operationId)
    if (!r) {
      throw new AisaasError('NOT_FOUND', `Credit reservation "${operationId}" not found`)
    }
    if (r.status === 'released' || r.status === 'settled') {
      return { ...r, allocations: r.allocations.map((a) => ({ ...a })) }
    }
    for (const alloc of r.allocations) {
      const g = this.grants.get(alloc.grantId)
      if (g) g.reservedAmount = Math.max(0, g.reservedAmount - alloc.amount)
    }
    r.status = 'released'
    if (reason !== undefined) r.reason = reason
    r.updatedAtMs = Math.floor(nowMs)
    return { ...r, allocations: r.allocations.map((a) => ({ ...a })) }
  }

  async reclaimExpiredReservations(nowMs: number): Promise<CreditReservation[]> {
    const ts = Math.floor(nowMs)
    const reclaimed: CreditReservation[] = []
    for (const r of this.reservations.values()) {
      if (r.status === 'reserved' && r.expiresAtMs <= ts) {
        reclaimed.push(await this.releaseAtomic(r.operationId, ts, 'reservation_ttl_expired'))
      }
    }
    return reclaimed
  }

  async expireGrants(options: ExpireGrantsOptions & { nowMs: number }): Promise<ExpireGrantsResult> {
    const nowMs = Math.floor(options.nowMs)
    const ratio = options.rolloverRatio !== undefined ? Math.max(0, Math.min(1, options.rolloverRatio)) : 1
    const rolloverTtlMs = options.rolloverTtlMs ?? DEFAULT_ROLLOVER_TTL_MS

    let expiredGrants = 0
    let expiredCredits = 0
    let rolledOverGrants = 0
    let rolledOverCredits = 0

    for (const g of Array.from(this.grants.values())) {
      if (options.accountId && g.accountId !== options.accountId) continue
      if (g.revokedAtMs !== null || g.expiresAtMs === null || g.expiresAtMs > nowMs) continue
      const unused = Math.max(0, g.remainingAmount - g.reservedAmount)
      if (unused <= 0) continue

      g.remainingAmount -= unused
      const cap =
        g.rolloverCap !== null
          ? g.rolloverCap
          : g.source === 'subscription' && options.defaultRolloverCap !== undefined
            ? options.defaultRolloverCap
            : 0
      const rolloverAmount = cap > 0 ? Math.min(cap, Math.floor(unused * ratio)) : 0
      const trulyExpired = unused - rolloverAmount

      expiredGrants += 1
      expiredCredits += trulyExpired

      const balBefore = await this.getBalance(g.accountId, nowMs)
      if (trulyExpired > 0) {
        this.ledger.set(`expire:${g.grantId}`, {
          entryId: `expire:${g.grantId}`,
          accountId: g.accountId,
          grantId: g.grantId,
          operationId: null,
          entryType: 'expire',
          delta: -trulyExpired,
          balanceAfter: balBefore.available,
          feature: null,
          modelId: null,
          costUsd: null,
          metadata: { source: g.source, expiredAtMs: g.expiresAtMs },
          createdAtMs: nowMs,
        })
      }

      if (rolloverAmount > 0) {
        const rolloverGrantId = `rollover:${g.grantId}`
        this.ledger.set(`rollover_out:${g.grantId}`, {
          entryId: `rollover_out:${g.grantId}`,
          accountId: g.accountId,
          grantId: g.grantId,
          operationId: null,
          entryType: 'rollover_out',
          delta: -rolloverAmount,
          balanceAfter: balBefore.available,
          feature: null,
          modelId: null,
          costUsd: null,
          metadata: { targetGrantId: rolloverGrantId },
          createdAtMs: nowMs,
        })
        if (!this.grants.has(rolloverGrantId)) {
          this.grants.set(rolloverGrantId, {
            grantId: rolloverGrantId,
            accountId: g.accountId,
            source: 'rollover',
            planId: g.planId,
            sourceRef: g.grantId,
            initialAmount: rolloverAmount,
            remainingAmount: rolloverAmount,
            reservedAmount: 0,
            rolloverCap: 0,
            expiresAtMs: nowMs + rolloverTtlMs,
            revokedAtMs: null,
            metadata: { rolledFromGrantId: g.grantId },
            createdAtMs: nowMs,
          })
          const balAfter = await this.getBalance(g.accountId, nowMs)
          this.ledger.set(`rollover_in:${g.grantId}`, {
            entryId: `rollover_in:${g.grantId}`,
            accountId: g.accountId,
            grantId: rolloverGrantId,
            operationId: null,
            entryType: 'rollover_in',
            delta: rolloverAmount,
            balanceAfter: balAfter.available,
            feature: null,
            modelId: null,
            costUsd: null,
            metadata: { rolledFromGrantId: g.grantId },
            createdAtMs: nowMs,
          })
          rolledOverGrants += 1
          rolledOverCredits += rolloverAmount
        }
      }
    }

    return {
      expiredGrants,
      expiredCredits,
      rolledOverGrants,
      rolledOverCredits,
    }
  }

  async clawbackBySourceRef(
    input: ClawbackCreditsInput & { nowMs: number },
  ): Promise<ClawbackCreditsResult> {
    const eventId = assertNonEmptyString(input.eventId, 'eventId')
    const accountId = assertNonEmptyString(input.accountId, 'accountId')
    const sourceRef = assertNonEmptyString(input.sourceRef, 'sourceRef')
    const nowMs = Math.floor(input.nowMs)
    const entryId = `clawback:${eventId}`

    const existing = this.ledger.get(entryId)
    if (existing) {
      const bal = await this.getBalance(accountId, nowMs)
      return {
        alreadyProcessed: true,
        clawedBack: Math.abs(existing.delta),
        unrecoveredShortfall: Number(existing.metadata?.unrecoveredShortfall ?? 0),
        affectedGrantIds: Array.isArray(existing.metadata?.affectedGrantIds)
          ? (existing.metadata.affectedGrantIds as string[])
          : [],
        balanceAfter: bal.available,
      }
    }

    const matching = Array.from(this.grants.values())
      .filter((g) => g.accountId === accountId && g.sourceRef === sourceRef && g.revokedAtMs === null)
      .sort((a, b) => b.createdAtMs - a.createdAtMs)

    const totalInitial = matching.reduce((sum, g) => sum + g.initialAmount, 0)
    const targetAmount =
      input.amount !== undefined ? Math.max(0, Math.floor(input.amount)) : totalInitial

    const initialSpendable = matching.reduce(
      (sum, g) => sum + Math.max(0, g.remainingAmount - g.reservedAmount),
      0,
    )
    const revokedReservationIds: string[] = []
    if (initialSpendable < targetAmount && matching.some((g) => g.reservedAmount > 0)) {
      const targetIds = new Set(matching.map((g) => g.grantId))
      const activeRes = Array.from(this.reservations.values())
        .filter(
          (r) =>
            r.accountId === accountId &&
            r.status === 'reserved' &&
            r.allocations.some((a) => targetIds.has(a.grantId)),
        )
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
      for (const r of activeRes) {
        await this.releaseAtomic(r.operationId, nowMs, 'revoked_by_refund_clawback')
        revokedReservationIds.push(r.operationId)
      }
    }

    let remainingToClaw = targetAmount
    let clawedBack = 0
    const affectedGrantIds: string[] = []

    for (const g of matching) {
      if (remainingToClaw <= 0) break
      const spendable = Math.max(0, g.remainingAmount - g.reservedAmount)
      const take = Math.min(spendable, remainingToClaw)
      const isFullGrantRevoke = input.amount === undefined
      if (take > 0) {
        g.remainingAmount -= take
        clawedBack += take
        remainingToClaw -= take
        affectedGrantIds.push(g.grantId)
      }
      if (isFullGrantRevoke) {
        g.revokedAtMs = nowMs
        if (!affectedGrantIds.includes(g.grantId)) affectedGrantIds.push(g.grantId)
      }
    }

    const unrecoveredShortfall = Math.max(0, targetAmount - clawedBack)
    const bal = await this.getBalance(accountId, nowMs)
    const negativeAdjustmentEntryId =
      unrecoveredShortfall > 0 ? `clawback_shortfall:${eventId}` : null

    this.ledger.set(entryId, {
      entryId,
      accountId,
      grantId: affectedGrantIds[0] ?? null,
      operationId: null,
      entryType: 'clawback',
      delta: -clawedBack,
      balanceAfter: bal.available,
      feature: null,
      modelId: null,
      costUsd: null,
      metadata: {
        sourceRef,
        targetAmount,
        clawedBack,
        unrecoveredShortfall,
        ...(revokedReservationIds.length > 0 ? { revokedReservationIds } : {}),
        ...(negativeAdjustmentEntryId ? { negativeAdjustmentEntryId } : {}),
        affectedGrantIds,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.metadata ?? {}),
      },
      createdAtMs: nowMs,
    })

    if (negativeAdjustmentEntryId) {
      this.ledger.set(negativeAdjustmentEntryId, {
        entryId: negativeAdjustmentEntryId,
        accountId,
        grantId: affectedGrantIds[0] ?? null,
        operationId: null,
        entryType: 'adjustment',
        delta: -unrecoveredShortfall,
        balanceAfter: bal.available - unrecoveredShortfall,
        feature: null,
        modelId: null,
        costUsd: null,
        metadata: {
          kind: 'clawback_shortfall_debt',
          clawbackEventId: eventId,
          sourceRef,
          unrecoveredShortfall,
          ...(input.reason ? { reason: input.reason } : {}),
        },
        createdAtMs: nowMs,
      })
    }

    return {
      alreadyProcessed: false,
      clawedBack,
      unrecoveredShortfall,
      ...(revokedReservationIds.length > 0 ? { revokedReservationIds } : {}),
      ...(negativeAdjustmentEntryId ? { negativeAdjustmentEntryId } : {}),
      affectedGrantIds,
      balanceAfter: bal.available,
    }
  }

  async refundAllocationAtomic(
    reservationOrLedgerId: string,
    options: RefundAllocationOptions & { nowMs: number },
  ): Promise<RefundAllocationResult> {
    const targetId = assertNonEmptyString(reservationOrLedgerId, 'reservationOrLedgerId')
    const nowMs = Math.floor(options.nowMs)
    const refundKey = options.refundId?.trim() || `refund_alloc:${targetId}`
    if (options.amount !== undefined) {
      assertPositiveInt(options.amount, 'amount')
    }

    let accountId: string | null = null
    let operationId: string | null = null
    let consumedAllocations: CreditAllocation[] = []

    const res = this.reservations.get(targetId)
    if (res) {
      if (res.status !== 'settled' || (res.settledAmount ?? 0) <= 0) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Reservation "${targetId}" is not settled with consumed credits (status=${res.status})`,
        )
      }
      accountId = res.accountId
      operationId = res.operationId
      consumedAllocations = splitCommitAllocations(res.allocations, res.settledAmount ?? res.amount)
        .filter((a) => a.settled > 0)
        .map((a) => ({ grantId: a.grantId, amount: a.settled }))
    } else {
      const entry = this.ledger.get(targetId)
      if (!entry) {
        throw new AisaasError(
          'NOT_FOUND',
          `No credit reservation or consume ledger entry found for "${targetId}"`,
        )
      }
      if (entry.entryType !== 'consume' || entry.delta >= 0) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `Ledger entry "${targetId}" is not a consume debit (entryType=${entry.entryType})`,
        )
      }
      accountId = entry.accountId
      operationId = entry.operationId
      if (entry.grantId) {
        consumedAllocations = [{ grantId: entry.grantId, amount: Math.abs(entry.delta) }]
      } else if (entry.operationId) {
        const linkedRes = this.reservations.get(entry.operationId)
        if (linkedRes && linkedRes.status === 'settled') {
          consumedAllocations = splitCommitAllocations(
            linkedRes.allocations,
            linkedRes.settledAmount ?? linkedRes.amount,
          )
            .filter((a) => a.settled > 0)
            .map((a) => ({ grantId: a.grantId, amount: a.settled }))
        }
      }
    }

    if (!accountId || consumedAllocations.length === 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Unable to resolve source bucket allocations for "${targetId}"`,
      )
    }

    if (this.ledger.has(`${refundKey}:0`) || this.ledger.has(`${refundKey}:audit`)) {
      const bal = await this.getBalance(accountId, nowMs)
      return {
        alreadyRefunded: true,
        operationId,
        refundedAmount: 0,
        discardedExpiredAmount: 0,
        restoredAllocations: [],
        discardedAllocations: [],
        balanceAfter: bal.available,
      }
    }

    const targets = selectReverseRefundAllocations(consumedAllocations, options.amount)
    const restoredAllocations: RefundAllocationItem[] = []
    const discardedAllocations: RefundAllocationItem[] = []
    let refundedAmount = 0
    let discardedExpiredAmount = 0

    for (let i = 0; i < targets.length; i += 1) {
      const item = targets[i]!
      const grant = this.grants.get(item.grantId)
      if (!grant) {
        discardedAllocations.push({
          grantId: item.grantId,
          source: 'unknown',
          amount: item.amount,
          reason: 'grant_missing',
        })
        continue
      }
      if (grant.revokedAtMs !== null) {
        discardedAllocations.push({
          grantId: grant.grantId,
          source: grant.source,
          amount: item.amount,
          reason: 'revoked',
        })
        continue
      }
      // Hard redline: expired buckets MUST be discarded, never laundered into permanent top-up credits.
      if (grant.expiresAtMs !== null && grant.expiresAtMs <= nowMs) {
        discardedExpiredAmount += item.amount
        discardedAllocations.push({
          grantId: grant.grantId,
          source: grant.source,
          amount: item.amount,
          reason: 'expired',
        })
        continue
      }

      const maxRestorable = Math.max(0, grant.initialAmount - grant.remainingAmount)
      const restorePart = Math.min(item.amount, maxRestorable)
      if (restorePart <= 0) continue

      grant.remainingAmount += restorePart
      refundedAmount += restorePart
      restoredAllocations.push({
        grantId: grant.grantId,
        source: grant.source,
        amount: restorePart,
      })
      const curBal = await this.getBalance(accountId, nowMs)
      this.ledger.set(`${refundKey}:${i}`, {
        entryId: `${refundKey}:${i}`,
        accountId,
        grantId: grant.grantId,
        operationId,
        entryType: 'adjustment',
        delta: restorePart,
        balanceAfter: curBal.available,
        feature: null,
        modelId: null,
        costUsd: null,
        metadata: {
          kind: 'refund_allocation',
          refundKey,
          targetId,
          sourceBucket: grant.source,
          ...(options.reason ? { reason: options.reason } : {}),
          ...(options.metadata ? { metadata: options.metadata } : {}),
        },
        createdAtMs: nowMs,
      })
    }

    const finalBal = await this.getBalance(accountId, nowMs)
    if (restoredAllocations.length === 0) {
      this.ledger.set(`${refundKey}:audit`, {
        entryId: `${refundKey}:audit`,
        accountId,
        grantId: discardedAllocations[0]?.grantId ?? null,
        operationId,
        entryType: 'adjustment',
        delta: 0,
        balanceAfter: finalBal.available,
        feature: null,
        modelId: null,
        costUsd: null,
        metadata: {
          kind: 'refund_allocation_discarded',
          refundKey,
          targetId,
          discardedExpiredAmount,
          discardedAllocations,
          ...(options.reason ? { reason: options.reason } : {}),
        },
        createdAtMs: nowMs,
      })
    }

    return {
      alreadyRefunded: false,
      operationId,
      refundedAmount,
      discardedExpiredAmount,
      restoredAllocations,
      discardedAllocations,
      balanceAfter: finalBal.available,
    }
  }

  async listLedger(
    accountId: string,
    options: ListCreditLedgerOptions = {},
  ): Promise<CreditLedgerEntry[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    const typeSet = options.entryTypes?.length ? new Set(options.entryTypes) : null

    const rows = Array.from(this.ledger.values())
      .filter((e) => e.accountId === accountId && (!typeSet || typeSet.has(e.entryType)))
      .sort((a, b) =>
        b.createdAtMs !== a.createdAtMs
          ? b.createdAtMs - a.createdAtMs
          : b.entryId.localeCompare(a.entryId),
      )

    return rows.slice(offset, offset + limit).map((e) => ({ ...e }))
  }
}

// ---------------------------------------------------------------------------
// High-Level CreditsLedger Engine
// ---------------------------------------------------------------------------

export interface CreditsLedgerOptions {
  defaultReservationTtlMs?: number
  now?: () => number
}

export class CreditsLedger {
  private readonly defaultReservationTtlMs: number
  private readonly now: () => number

  constructor(
    private readonly store: CreditsLedgerStore = new InMemoryCreditsLedgerStore(),
    options: CreditsLedgerOptions = {},
  ) {
    this.defaultReservationTtlMs = options.defaultReservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  init(): Promise<void> {
    return this.store.init()
  }

  grant(input: GrantCreditsInput): Promise<GrantCreditsResult> {
    return this.store.grant({
      ...input,
      nowMs: input.nowMs ?? this.now(),
    })
  }

  getGrant(grantId: string): Promise<CreditGrant | null> {
    return this.store.getGrant(grantId)
  }

  async listGrants(accountId: string, options?: ListGrantsOptions): Promise<CreditGrant[]> {
    const cleanId = assertNonEmptyString(accountId, 'accountId')
    if (typeof this.store.listGrants === 'function') {
      return this.store.listGrants(cleanId, options)
    }
    const bal = await this.store.getBalance(cleanId, options?.nowMs ?? this.now())
    return bal.activeGrants
  }

  async updateGrantMetadata(
    grantId: string,
    patch: Record<string, unknown>,
  ): Promise<CreditGrant | null> {
    const cleanId = assertNonEmptyString(grantId, 'grantId')
    if (typeof this.store.updateGrantMetadata === 'function') {
      return this.store.updateGrantMetadata(cleanId, patch)
    }
    return this.store.getGrant(cleanId)
  }

  getBalance(accountId: string, nowMs = this.now()): Promise<CreditBalanceSnapshot> {
    return this.store.getBalance(assertNonEmptyString(accountId, 'accountId'), nowMs)
  }

  async getBucketedBalance(accountId: string, nowMs = this.now()): Promise<BucketedCreditBalance> {
    const snapshot = await this.getBalance(accountId, nowMs)
    return summarizeBucketedBalance(snapshot)
  }

  async refundAllocation(
    reservationOrLedgerId: string,
    options: RefundAllocationOptions = {},
  ): Promise<RefundAllocationResult> {
    if (typeof this.store.refundAllocationAtomic !== 'function') {
      throw new AisaasError(
        'VALIDATION_ERROR',
        'Configured CreditsLedgerStore does not support refundAllocationAtomic',
      )
    }
    return this.store.refundAllocationAtomic(
      assertNonEmptyString(reservationOrLedgerId, 'reservationOrLedgerId'),
      {
        ...options,
        nowMs: options.nowMs ?? this.now(),
      },
    )
  }

  getReservation(operationId: string): Promise<CreditReservation | null> {
    return this.store.getReservation(operationId)
  }

  reserve(input: ReserveCreditsInput): Promise<CreditReservation> {
    return this.store.reserveAtomic({
      operationId: assertNonEmptyString(input.operationId, 'operationId'),
      accountId: assertNonEmptyString(input.accountId, 'accountId'),
      feature: assertNonEmptyString(input.feature, 'feature'),
      amount: assertPositiveInt(input.amount, 'amount'),
      ttlMs: input.ttlMs ?? this.defaultReservationTtlMs,
      nowMs: input.nowMs ?? this.now(),
    })
  }

  commit(operationId: string, options: CommitCreditsOptions = {}): Promise<CommitCreditsResult> {
    return this.store.commitAtomic(assertNonEmptyString(operationId, 'operationId'), {
      ...options,
      nowMs: options.nowMs ?? this.now(),
    })
  }

  release(operationId: string, reason?: string, nowMs = this.now()): Promise<CreditReservation> {
    return this.store.releaseAtomic(assertNonEmptyString(operationId, 'operationId'), nowMs, reason)
  }

  reclaimExpiredReservations(nowMs = this.now()): Promise<CreditReservation[]> {
    return this.store.reclaimExpiredReservations(nowMs)
  }

  expireGrants(options: ExpireGrantsOptions = {}): Promise<ExpireGrantsResult> {
    return this.store.expireGrants({
      ...options,
      nowMs: options.nowMs ?? this.now(),
    })
  }

  async runMaintenance(
    options: CreditsMaintenanceOptions = {},
  ): Promise<CreditsMaintenanceResult> {
    const nowMs = options.nowMs ?? this.now()
    const reclaimed = await this.reclaimExpiredReservations(nowMs)
    const expired = await this.expireGrants({
      nowMs,
      ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
      ...(options.defaultRolloverCap !== undefined
        ? { defaultRolloverCap: options.defaultRolloverCap }
        : {}),
      ...(options.rolloverTtlMs !== undefined ? { rolloverTtlMs: options.rolloverTtlMs } : {}),
      ...(options.rolloverRatio !== undefined ? { rolloverRatio: options.rolloverRatio } : {}),
    })
    return {
      reclaimedReservations: reclaimed.length,
      ...expired,
    }
  }

  clawbackBySourceRef(input: ClawbackCreditsInput): Promise<ClawbackCreditsResult> {
    return this.store.clawbackBySourceRef({
      ...input,
      nowMs: input.nowMs ?? this.now(),
    })
  }

  listLedger(accountId: string, options?: ListCreditLedgerOptions): Promise<CreditLedgerEntry[]> {
    return this.store.listLedger(assertNonEmptyString(accountId, 'accountId'), options)
  }
}

export function createCreditsLedger(
  backend?: CreditsSqlBackend | CreditsLedgerStore,
  options?: SqlCreditsLedgerOptions & CreditsLedgerOptions,
): CreditsLedger {
  if (!backend) {
    return new CreditsLedger(new InMemoryCreditsLedgerStore(), options)
  }
  if (typeof (backend as CreditsLedgerStore).reserveAtomic === 'function') {
    return new CreditsLedger(backend as CreditsLedgerStore, options)
  }
  return new CreditsLedger(
    new SqlCreditsLedgerStore(backend as CreditsSqlBackend, options),
    options,
  )
}

export function getBucketedBalance(
  ledger: CreditsLedger,
  accountId: string,
  nowMs?: number,
): Promise<BucketedCreditBalance> {
  return ledger.getBucketedBalance(accountId, nowMs)
}

export function refundAllocation(
  ledger: CreditsLedger,
  reservationOrLedgerId: string,
  options?: RefundAllocationOptions,
): Promise<RefundAllocationResult> {
  return ledger.refundAllocation(reservationOrLedgerId, options)
}

// ---------------------------------------------------------------------------
// Multi-Model Cost Multiplier & Margin Protection Helper
// ---------------------------------------------------------------------------

export const DEFAULT_MODEL_CREDIT_MULTIPLIERS: Readonly<Record<string, number>> = {
  fast: 1,
  standard: 2,
  reasoning: 5,
  'gemini-2.5-flash-lite': 1,
  'gemini-2.5-flash': 2,
  'gemini-2.5-pro': 5,
  'gpt-4o-mini': 1,
  'gpt-4o': 3,
  'claude-3-5-haiku': 1,
  'claude-3-7-sonnet': 4,
  'glm-5-turbo': 1,
}

export interface CalculateModelCreditsInput {
  /** Base credit cost of the action before model tier scaling (default: 1). */
  baseCredits?: number
  modelId?: string
  /** Optional custom model multiplier table overriding defaults. */
  multipliers?: Readonly<Record<string, number>>
  /** Optional estimated vendor API cost in USD for margin-floor enforcement. */
  estimatedCostUsd?: number
  /** Revenue value per credit in USD (e.g. `$0.05` when $10 buys 200 credits). */
  usdPerCredit?: number
  /** Target minimum gross margin in `[0, 0.99)` (default: `0.70` = 70%). */
  targetGrossMargin?: number
  /** Minimum credits returned (default: 1). */
  minCredits?: number
}

export interface CalculateModelCreditsResult {
  credits: number
  multiplierApplied: number
  baseScaledCredits: number
  marginFloorCredits: number
  marginFloorTriggered: boolean
}

export function calculateModelCredits(
  input: CalculateModelCreditsInput,
): CalculateModelCreditsResult {
  const baseCredits = Math.max(1, input.baseCredits ?? 1)
  const minCredits = Math.max(1, Math.floor(input.minCredits ?? 1))
  const modelKey = input.modelId?.trim() ?? ''
  const table = input.multipliers ?? DEFAULT_MODEL_CREDIT_MULTIPLIERS

  let multiplier = 1
  if (modelKey) {
    if (typeof table[modelKey] === 'number' && table[modelKey] > 0) {
      multiplier = table[modelKey]
    } else if (
      typeof DEFAULT_MODEL_CREDIT_MULTIPLIERS[modelKey] === 'number' &&
      DEFAULT_MODEL_CREDIT_MULTIPLIERS[modelKey] > 0
    ) {
      multiplier = DEFAULT_MODEL_CREDIT_MULTIPLIERS[modelKey]
    }
  }

  const baseScaledCredits = Math.max(minCredits, Math.ceil(baseCredits * multiplier))

  let marginFloorCredits = 0
  if (
    typeof input.estimatedCostUsd === 'number' &&
    input.estimatedCostUsd > 0 &&
    typeof input.usdPerCredit === 'number' &&
    input.usdPerCredit > 0
  ) {
    const margin = Math.max(0, Math.min(0.99, input.targetGrossMargin ?? 0.7))
    const requiredRevenueUsd = input.estimatedCostUsd / (1 - margin)
    marginFloorCredits = Math.ceil(requiredRevenueUsd / input.usdPerCredit)
  }

  const credits = Math.max(minCredits, baseScaledCredits, marginFloorCredits)
  return {
    credits,
    multiplierApplied: multiplier,
    baseScaledCredits,
    marginFloorCredits,
    marginFloorTriggered: marginFloorCredits > baseScaledCredits,
  }
}

// ---------------------------------------------------------------------------
// Drop-in Commerce Webhook & /api/account/me Integration
// ---------------------------------------------------------------------------

export interface CommerceCreditsHooksOptions {
  /** Custom ledger factory per request; defaults to `createCreditsLedger(db)` with automatic schema init. */
  getLedger?: (db: CommerceDb, env: CommerceEnv) => CreditsLedger
  tablePrefix?: string
  /** Optional one-time welcome credits granted when a new account signs up. */
  welcomeCredits?: number
  /** Optional TTL in days for welcome credits (omit for never-expiring welcome credits). */
  welcomeCreditDays?: number
  /** Optional default initial refund-window intro credit cap for first-cycle subscription grants. */
  introCredits?: number
  /** Optional default refund-window duration in days before unlocking remaining intro credits (default: 14). */
  introWindowDays?: number
  /** Default subscription cycle expiry in days when `plan.creditCycleDays` is unset (month=31, year=366). */
  defaultSubscriptionCycleDays?: { month?: number; year?: number }
  /** Default rollover cap for subscription plans when `plan.rolloverCap` / `plan.grants?.rolloverCap` is unset. */
  defaultSubscriptionRolloverCap?: number | null
  /**
   * Optional 14-day first-payment refund-window anti-abuse protection:
   * when provided, consults `evaluateRefundWindowQuota` to cap initial grant during the window.
   */
  loadPaymentHistory?: (
    accountId: string,
    db: CommerceDb,
    env: CommerceEnv,
  ) => Promise<PaymentHistoryRecord[]>
  /** Optional custom resolver overriding `plan.credits` / `plan.grants.credits`. */
  resolvePlanCredits?: (event: CommercePaymentEvent) => number | null
  /** Whether to include recent ledger entries inside `/api/account/me` `credits` block (default: false). */
  includeRecentLedgerInAccountMe?: boolean
  now?: () => number
}

function resolveCreditsFromPlan(plan: PlanDefinition | null): number {
  if (!plan) return 0
  if (typeof plan.credits === 'number' && Number.isFinite(plan.credits) && plan.credits > 0) {
    return Math.floor(plan.credits)
  }
  const grantVal = plan.grants?.credits
  if (typeof grantVal === 'number' && Number.isFinite(grantVal) && grantVal > 0) {
    return Math.floor(grantVal)
  }
  return 0
}

function resolveIntroCreditsFromPlan(
  plan: PlanDefinition | null,
  fallback: number | undefined,
): number | null {
  if (
    typeof plan?.introCredits === 'number' &&
    Number.isFinite(plan.introCredits) &&
    plan.introCredits > 0
  ) {
    return Math.floor(plan.introCredits)
  }
  const grantVal = plan?.grants?.introCredits
  if (typeof grantVal === 'number' && Number.isFinite(grantVal) && grantVal > 0) {
    return Math.floor(grantVal)
  }
  if (typeof fallback === 'number' && Number.isFinite(fallback) && fallback > 0) {
    return Math.floor(fallback)
  }
  return null
}

function resolveIntroWindowDaysFromPlan(
  plan: PlanDefinition | null,
  fallback: number | undefined,
): number {
  if (
    typeof plan?.introWindowDays === 'number' &&
    Number.isFinite(plan.introWindowDays) &&
    plan.introWindowDays > 0
  ) {
    return Math.floor(plan.introWindowDays)
  }
  const grantVal = plan?.grants?.introWindowDays
  if (typeof grantVal === 'number' && Number.isFinite(grantVal) && grantVal > 0) {
    return Math.floor(grantVal)
  }
  if (typeof fallback === 'number' && Number.isFinite(fallback) && fallback > 0) {
    return Math.floor(fallback)
  }
  return 14
}

/**
 * Idempotently unlocks the remaining `fullCredits - introCredits` after a subscription's
 * refund-window intro period elapses (e.g. 14 days at 250cr -> +250cr to reach 500cr).
 * Mints `${baseGrantId}:intro_unlock` sharing the base grant's `sourceRef` so full/partial
 * refund clawbacks revoke both the initial grant and the unlocked delta atomically.
 */
export async function ensureIntroCreditsUnlock(
  ledger: CreditsLedger,
  input: EnsureIntroCreditsUnlockInput,
): Promise<EnsureIntroCreditsUnlockResult> {
  const accountId = assertNonEmptyString(input.accountId, 'accountId')
  const baseGrantId = assertNonEmptyString(input.baseGrantId, 'baseGrantId')
  const nowMs = Math.floor(input.nowMs ?? Date.now())
  const introWindowDays =
    typeof input.introWindowDays === 'number' && Number.isFinite(input.introWindowDays)
      ? Math.max(0, input.introWindowDays)
      : 14
  const firstPaidAtMs = Math.floor(input.firstPaidAtMs)
  const unlockAtMs = firstPaidAtMs + Math.floor(introWindowDays * DAY_MS)
  const unlockGrantId = `${baseGrantId}:intro_unlock`

  const introCredits = Math.max(0, Math.floor(input.introCredits))
  const fullCredits = Math.max(0, Math.floor(input.fullCredits))
  const deltaCredits = fullCredits - introCredits

  if (!Number.isFinite(deltaCredits) || deltaCredits <= 0) {
    return {
      unlocked: false,
      alreadyUnlocked: false,
      reason: 'no_delta',
      unlockGrantId,
      deltaCredits: 0,
      unlockAtMs,
    }
  }

  const existingUnlock = await ledger.getGrant(unlockGrantId)
  if (existingUnlock) {
    const bal = await ledger.getBalance(accountId, nowMs)
    return {
      unlocked: false,
      alreadyUnlocked: true,
      reason: 'already_unlocked',
      unlockGrantId,
      deltaCredits: existingUnlock.initialAmount,
      unlockAtMs,
      grant: existingUnlock,
      balanceAfter: bal.available,
    }
  }

  const baseGrant = await ledger.getGrant(baseGrantId)
  if (baseGrant && baseGrant.revokedAtMs !== null) {
    return {
      unlocked: false,
      alreadyUnlocked: false,
      reason: 'base_grant_revoked',
      unlockGrantId,
      deltaCredits,
      unlockAtMs,
    }
  }

  // Respect partial-refund scaling or cancellation recorded on the base grant during the intro window
  let effectiveFullCredits = fullCredits
  if (baseGrant?.metadata) {
    const refundedRatio = Number(baseGrant.metadata.refundedRatio ?? 0)
    if (Number.isFinite(refundedRatio) && refundedRatio > 0) {
      effectiveFullCredits = Math.max(0, Math.round(fullCredits * Math.max(0, 1 - refundedRatio)))
    } else if (
      typeof baseGrant.metadata.scaledFullCredits === 'number' &&
      Number.isFinite(baseGrant.metadata.scaledFullCredits)
    ) {
      effectiveFullCredits = Math.max(0, Math.floor(baseGrant.metadata.scaledFullCredits))
    }
  }

  const effectiveDeltaCredits = effectiveFullCredits - introCredits
  if (!Number.isFinite(effectiveDeltaCredits) || effectiveDeltaCredits <= 0) {
    return {
      unlocked: false,
      alreadyUnlocked: false,
      reason: 'no_delta',
      unlockGrantId,
      deltaCredits: 0,
      unlockAtMs,
    }
  }

  if (nowMs < unlockAtMs) {
    return {
      unlocked: false,
      alreadyUnlocked: false,
      reason: 'within_intro_window',
      unlockGrantId,
      deltaCredits: effectiveDeltaCredits,
      unlockAtMs,
    }
  }

  const expiresAtMs =
    input.expiresAtMs !== undefined ? input.expiresAtMs : (baseGrant?.expiresAtMs ?? null)
  if (expiresAtMs !== null && expiresAtMs <= nowMs) {
    return {
      unlocked: false,
      alreadyUnlocked: false,
      reason: 'period_expired',
      unlockGrantId,
      deltaCredits: effectiveDeltaCredits,
      unlockAtMs,
    }
  }

  const sourceRef =
    input.sourceRef !== undefined
      ? input.sourceRef
      : (baseGrant?.sourceRef ?? input.subscriptionId ?? null)
  const planId = input.planId !== undefined ? input.planId : (baseGrant?.planId ?? null)
  const rolloverCap =
    input.rolloverCap !== undefined ? input.rolloverCap : (baseGrant?.rolloverCap ?? null)

  const grantRes = await ledger.grant({
    grantId: unlockGrantId,
    accountId,
    amount: effectiveDeltaCredits,
    source: 'subscription',
    planId,
    sourceRef,
    expiresAtMs,
    rolloverCap,
    metadata: {
      introUnlock: true,
      baseGrantId,
      ...(input.subscriptionId ? { subscriptionId: input.subscriptionId } : {}),
      ...(input.periodKey ? { periodKey: input.periodKey } : {}),
      firstPaidAtMs,
      introWindowDays,
      introCredits,
      fullCredits: effectiveFullCredits,
    },
    nowMs,
  })

  if (grantRes.alreadyExists) {
    return {
      unlocked: false,
      alreadyUnlocked: true,
      reason: 'already_unlocked',
      unlockGrantId,
      deltaCredits: grantRes.grant.initialAmount,
      unlockAtMs,
      grant: grantRes.grant,
      balanceAfter: grantRes.balanceAfter,
    }
  }

  return {
    unlocked: true,
    alreadyUnlocked: false,
    reason: 'unlocked',
    unlockGrantId,
    deltaCredits: effectiveDeltaCredits,
    unlockAtMs,
    grant: grantRes.grant,
    balanceAfter: grantRes.balanceAfter,
  }
}

function resolveRolloverCapFromPlan(
  plan: PlanDefinition | null,
  fallback: number | null | undefined,
): number | null {
  if (typeof plan?.rolloverCap === 'number' && plan.rolloverCap >= 0) {
    return Math.floor(plan.rolloverCap)
  }
  const grantVal = plan?.grants?.rolloverCap
  if (typeof grantVal === 'number' && grantVal >= 0) {
    return Math.floor(grantVal)
  }
  return fallback ?? null
}

function resolveOneTimeValidDays(plan: PlanDefinition | null): number | null {
  if (typeof plan?.creditCycleDays === 'number' && plan.creditCycleDays > 0) {
    return Math.floor(plan.creditCycleDays)
  }
  const validDays = plan?.grants?.validDays ?? plan?.grants?.creditCycleDays
  if (typeof validDays === 'number' && validDays > 0) {
    return Math.floor(validDays)
  }
  return null
}

function resolveSubscriptionCycleDays(
  plan: PlanDefinition | null,
  defaults?: { month?: number; year?: number },
): number {
  if (typeof plan?.creditCycleDays === 'number' && plan.creditCycleDays > 0) {
    return Math.floor(plan.creditCycleDays)
  }
  const grantVal = plan?.grants?.creditCycleDays
  if (typeof grantVal === 'number' && grantVal > 0) {
    return Math.floor(grantVal)
  }
  if (plan?.interval === 'year') return defaults?.year ?? 366
  return defaults?.month ?? 31
}

/**
 * Creates drop-in `CommerceHooks` that automatically wire `@aisaaskit/kit/credits` into
 * `registerCommerce(app, { plans, hooks: createCommerceCreditsHooks(...) })`:
 * - `onAccountCreated`: optional welcome bonus credits
 * - `onPaymentConfirmed`: idempotent subscription cycle grants (expiring + optional rollover) or permanent top-up packs
 * - `onRefund`: idempotent full or pro-rata partial refund / chargeback clawback
 * - `extendAccountMe`: exposes real-time `credits` snapshot in `GET /api/account/me`
 */
export function createCommerceCreditsHooks(
  options: CommerceCreditsHooksOptions = {},
): CommerceHooks {
  const now = options.now ?? (() => Date.now())
  const resolveLedger = async (db: CommerceDb, env: CommerceEnv): Promise<CreditsLedger> => {
    const ledger = options.getLedger
      ? options.getLedger(db, env)
      : createCreditsLedger(db, { tablePrefix: options.tablePrefix, now })
    await ledger.init()
    return ledger
  }

  return {
    async onAccountCreated(event: CommerceAccountCreatedEvent): Promise<void> {
      const welcome = Math.floor(options.welcomeCredits ?? 0)
      if (welcome <= 0) return
      const ledger = await resolveLedger(event.db, event.env)
      const nowMs = now()
      await ledger.grant({
        grantId: `welcome:${event.accountId}`,
        accountId: event.accountId,
        amount: welcome,
        source: 'welcome',
        ttlMs:
          typeof options.welcomeCreditDays === 'number' && options.welcomeCreditDays > 0
            ? options.welcomeCreditDays * DAY_MS
            : null,
        metadata: { source: 'welcome' },
        nowMs,
      })
    },

    async onPaymentConfirmed(event: CommercePaymentEvent): Promise<void> {
      const resolvedRaw = options.resolvePlanCredits
        ? options.resolvePlanCredits(event)
        : resolveCreditsFromPlan(event.plan)
      const fullCredits = Math.floor(resolvedRaw ?? 0)
      let grantAmount = fullCredits
      if (grantAmount <= 0) return

      const ledger = await resolveLedger(event.db, event.env)
      const occurredMs = Date.parse(event.occurredAt)
      const nowMs = Number.isFinite(occurredMs) ? occurredMs : now()
      const isSubscription = event.plan?.mode === 'subscription'

      const introCredits = isSubscription
        ? resolveIntroCreditsFromPlan(event.plan, options.introCredits)
        : null
      const introWindowDays = resolveIntroWindowDaysFromPlan(event.plan, options.introWindowDays)

      let refundWindowApplied = false
      let introWindowApplied = false
      let firstPaidAtMs: number | null = null

      if (options.loadPaymentHistory && isSubscription) {
        const payments = await options.loadPaymentHistory(event.accountId, event.db, event.env)
        if (payments.length > 0) {
          const decision = evaluateRefundWindowQuota({
            planFullQuota: fullCredits,
            now: new Date(nowMs),
            payments,
            refundWindowDays: introWindowDays,
          })
          if (decision.inRefundWindow) {
            const firstActivePaidMs = payments
              .filter(
                (p) =>
                  p.isFirstPayment !== false &&
                  p.status !== 'refunded' &&
                  !(p.amountCents > 0 && p.refundedCents >= p.amountCents),
              )
              .map((p) => Date.parse(p.paidAt))
              .filter((ts) => Number.isFinite(ts))
              .sort((a, b) => a - b)[0]
            firstPaidAtMs = firstActivePaidMs ?? nowMs
            if (introCredits !== null && introCredits > 0 && introCredits < fullCredits) {
              const capped = decision.historicalRefundAbuseDetected
                ? Math.min(introCredits, decision.allowedQuota)
                : introCredits
              if (capped > 0 && capped < fullCredits) {
                grantAmount = capped
                refundWindowApplied = true
                introWindowApplied = true
              }
            } else if (decision.allowedQuota > 0 && decision.allowedQuota < fullCredits) {
              grantAmount = decision.allowedQuota
              refundWindowApplied = true
              introWindowApplied = true
            }
          }
        }
      } else if (
        isSubscription &&
        introCredits !== null &&
        introCredits > 0 &&
        introCredits < fullCredits
      ) {
        const priorSubscriptionGrants = await ledger.listGrants(event.accountId, {
          sources: ['subscription'],
          includeRevoked: true,
          includeExpired: true,
        })
        const hasPriorSubscriptionGrant = priorSubscriptionGrants.some(
          (g) => g.grantId !== `pay:${event.transactionId}`,
        )
        if (!hasPriorSubscriptionGrant) {
          grantAmount = introCredits
          introWindowApplied = true
          firstPaidAtMs = nowMs
        }
      }

      const oneTimeDays = isSubscription ? null : resolveOneTimeValidDays(event.plan)
      const ttlMs = isSubscription
        ? resolveSubscriptionCycleDays(event.plan, options.defaultSubscriptionCycleDays) * DAY_MS
        : oneTimeDays !== null
          ? oneTimeDays * DAY_MS
          : null
      const rolloverCap = isSubscription
        ? resolveRolloverCapFromPlan(event.plan, options.defaultSubscriptionRolloverCap)
        : null

      await ledger.grant({
        grantId: `pay:${event.transactionId}`,
        accountId: event.accountId,
        amount: grantAmount,
        source: isSubscription ? 'subscription' : 'topup',
        planId: event.planId,
        sourceRef: event.transactionId,
        ttlMs,
        rolloverCap,
        metadata: {
          provider: event.provider,
          eventId: event.eventId,
          amountCents: event.amountCents,
          currency: event.currency,
          ...(event.subscriptionId ? { subscriptionId: event.subscriptionId } : {}),
          ...(refundWindowApplied ? { refundWindowHalfGrant: true } : {}),
          ...(introWindowApplied
            ? {
                introWindowApplied: true,
                introCredits: grantAmount,
                fullCredits,
                introWindowDays,
                firstPaidAtMs: firstPaidAtMs ?? nowMs,
              }
            : {}),
        },
        nowMs,
      })
    },

    async onRefund(event: CommerceRefundEvent): Promise<void> {
      const ledger = await resolveLedger(event.db, event.env)
      const occurredMs = Date.parse(event.occurredAt)
      const nowMs = Number.isFinite(occurredMs) ? occurredMs : now()

      // Sandbox rehearsal refunds generate a new `sbx-ref-*` order id; revoke all active `sbx-*` grants.
      if (event.provider === 'sandbox' && !event.partial) {
        const bal = await ledger.getBalance(event.accountId, nowMs)
        const sbxRefs = Array.from(
          new Set(
            bal.activeGrants
              .map((g) => g.sourceRef)
              .filter(
                (ref): ref is string =>
                  typeof ref === 'string' && (ref.startsWith('sbx-') || ref.startsWith('sbx_')),
              ),
          ),
        )
        for (let i = 0; i < sbxRefs.length; i += 1) {
          await ledger.clawbackBySourceRef({
            eventId: `${event.eventId}:sbx:${i}`,
            accountId: event.accountId,
            sourceRef: sbxRefs[i]!,
            reason: 'sandbox_refund',
            nowMs,
          })
        }
        return
      }

      let clawbackAmount: number | undefined
      if (event.partial && event.plan && event.plan.amountCents > 0 && event.amountCents > 0) {
        const planCredits = resolveCreditsFromPlan(event.plan)
        if (planCredits > 0) {
          const ratio = Math.min(1, event.amountCents / event.plan.amountCents)
          const baseGrant = await ledger.getGrant(`pay:${event.transactionId}`)
          const unlockGrant = await ledger.getGrant(`pay:${event.transactionId}:intro_unlock`)
          if (baseGrant?.metadata?.introWindowApplied === true) {
            const prevRatio = Number(baseGrant.metadata.refundedRatio ?? 0)
            const cumulativeRatio = Math.min(
              1,
              (Number.isFinite(prevRatio) && prevRatio > 0 ? prevRatio : 0) + ratio,
            )
            const fullC = Number(baseGrant.metadata.fullCredits ?? planCredits)
            const introC = Number(baseGrant.metadata.introCredits ?? baseGrant.initialAmount)
            const scaledFullCredits = Math.max(0, Math.round(fullC * (1 - cumulativeRatio)))
            const rawPrevClawedBack = Number(baseGrant.metadata.cumulativeClawedBack ?? 0)
            const cumulativeClawedBack =
              Number.isFinite(rawPrevClawedBack) && rawPrevClawedBack > 0 ? rawPrevClawedBack : 0

            if (!unlockGrant) {
              // Still within the 14-day intro window: only introC was minted so far!
              // Claw back ONLY the incremental excess of remaining entitled intro credits
              // over the new entitled total `scaledFullCredits` (accounting for prior partial-refund clawbacks).
              const currentlyEntitledNow = Math.min(introC, scaledFullCredits)
              clawbackAmount = Math.max(0, introC - cumulativeClawedBack - currentlyEntitledNow)
            } else {
              clawbackAmount = Math.max(1, Math.round(planCredits * ratio))
            }

            await ledger.updateGrantMetadata(baseGrant.grantId, {
              refundedRatio: cumulativeRatio,
              scaledFullCredits,
              cumulativeClawedBack: cumulativeClawedBack + (clawbackAmount ?? 0),
            })
          } else {
            clawbackAmount = Math.max(1, Math.round(planCredits * ratio))
          }
        }
      }

      if (clawbackAmount === 0) {
        return
      }

      await ledger.clawbackBySourceRef({
        eventId: event.eventId,
        accountId: event.accountId,
        sourceRef: event.transactionId,
        ...(clawbackAmount !== undefined ? { amount: clawbackAmount } : {}),
        reason: event.chargeback
          ? 'chargeback'
          : event.partial
            ? 'partial_refund'
            : 'full_refund',
        metadata: {
          provider: event.provider,
          planId: event.planId,
          refundAmountCents: event.amountCents,
          partial: event.partial,
          chargeback: event.chargeback,
        },
        nowMs,
      })
    },

    async extendAccountMe(ctx: ExtendAccountMeContext): Promise<Record<string, unknown>> {
      const ledger = await resolveLedger(ctx.db, ctx.env)
      const nowMs = now()
      // Query active/non-expired subscription grants directly without any limit: 20 ledger truncation!
      const candidateGrants = await ledger.listGrants(ctx.accountId, {
        sources: ['subscription'],
        includeRevoked: false,
        includeExpired: false,
        nowMs,
      })
      for (const grant of candidateGrants) {
        if (grant.metadata?.introWindowApplied !== true) continue
        const introC = Number(grant.metadata.introCredits)
        const fullC = Number(grant.metadata.fullCredits)
        const firstPaid = Number(grant.metadata.firstPaidAtMs)
        const windowDays = Number(grant.metadata.introWindowDays ?? options.introWindowDays ?? 14)
        if (
          Number.isFinite(introC) &&
          Number.isFinite(fullC) &&
          fullC > introC &&
          Number.isFinite(firstPaid)
        ) {
          await ensureIntroCreditsUnlock(ledger, {
            accountId: ctx.accountId,
            subscriptionId:
              typeof grant.metadata.subscriptionId === 'string'
                ? grant.metadata.subscriptionId
                : null,
            baseGrantId: grant.grantId,
            introCredits: introC,
            fullCredits: fullC,
            firstPaidAtMs: firstPaid,
            introWindowDays: Number.isFinite(windowDays) ? windowDays : 14,
            nowMs,
          })
        }
      }
      const bal = await ledger.getBalance(ctx.accountId, nowMs)
      const recentLedger = options.includeRecentLedgerInAccountMe
        ? await ledger.listLedger(ctx.accountId, { limit: 20 })
        : undefined

      return {
        credits: {
          available: bal.available,
          reserved: bal.reserved,
          total_remaining: bal.totalRemaining,
          next_expires_at_ms: bal.nextExpiresAtMs,
          active_grants: bal.activeGrants.map((g) => ({
            grant_id: g.grantId,
            source: g.source,
            plan_id: g.planId,
            remaining: g.remainingAmount,
            reserved: g.reservedAmount,
            available: Math.max(0, g.remainingAmount - g.reservedAmount),
            expires_at_ms: g.expiresAtMs,
            rollover_cap: g.rolloverCap,
          })),
          ...(recentLedger ? { recent_ledger: recentLedger } : {}),
        },
      }
    },
  }
}

/**
 * Composes multiple `CommerceHooks` objects cleanly (e.g. `createCommerceCreditsHooks()`
 * + app-specific hooks). Lifecycle hooks run sequentially; `extendAccountMe` shallow-merges
 * returned fields in order; `resolveActivePlan` returns the last non-null override.
 */
export function composeCommerceHooks(
  ...hooksList: ReadonlyArray<CommerceHooks | null | undefined>
): CommerceHooks {
  const valid = hooksList.filter((h): h is CommerceHooks => Boolean(h))
  return {
    async onAccountCreated(event) {
      for (const h of valid) {
        if (h.onAccountCreated) await h.onAccountCreated(event)
      }
    },
    async onPaymentConfirmed(event) {
      for (const h of valid) {
        if (h.onPaymentConfirmed) await h.onPaymentConfirmed(event)
      }
    },
    async onRefund(event) {
      for (const h of valid) {
        if (h.onRefund) await h.onRefund(event)
      }
    },
    async onSubscriptionChanged(event) {
      for (const h of valid) {
        if (h.onSubscriptionChanged) await h.onSubscriptionChanged(event)
      }
    },
    async resolveActivePlan(input) {
      let current = input.computed
      for (const h of valid) {
        if (h.resolveActivePlan) {
          current = await h.resolveActivePlan({ ...input, computed: current })
        }
      }
      return current
    },
    async extendAccountMe(ctx) {
      const merged: Record<string, unknown> = {}
      for (const h of valid) {
        if (h.extendAccountMe) {
          const part = await h.extendAccountMe(ctx)
          if (part && typeof part === 'object' && !Array.isArray(part)) {
            Object.assign(merged, part)
          }
        }
      }
      return merged
    },
  }
}

/**
 * Parse a Paddle v2 minor-unit monetary amount that may carry a leading sign
 * (e.g. adjustment/refund `totals.total: "-1450"` or `"1450"` or `-1450`).
 * Returns the positive integer minor-unit magnitude, or `null` when absent/invalid/zero.
 */
export function parsePaddleSignedAmountMinor(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null
    const mag = Math.round(Math.abs(raw))
    return mag > 0 ? mag : null
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^[+-]?\d+$/.test(trimmed)) return null
  const mag = Math.abs(Number(trimmed))
  return Number.isFinite(mag) && mag > 0 ? Math.floor(mag) : null
}

/**
 * Compute proportional credit clawback for a full or partial refund.
 */
export function computeProRataRefundCredits(opts: {
  grantedCredits: number
  paidAmountMinor: number
  refundAmountMinor: number | null
  isFullRefund?: boolean
}): number {
  const granted = Math.max(0, Math.floor(opts.grantedCredits))
  if (granted <= 0) return 0
  if (opts.isFullRefund || opts.refundAmountMinor === null) return granted
  const paid = Math.max(0, Math.floor(opts.paidAmountMinor))
  const refund = Math.max(0, Math.floor(opts.refundAmountMinor))
  if (paid <= 0 || refund <= 0) return 0
  if (refund >= paid) return granted
  return Math.min(granted, Math.max(1, Math.round((granted * refund) / paid)))
}

export interface PlanARouteInput {
  accountId: string | null
  isPaidPlan: boolean
  cost: number
  action: string
  ledger: CreditsLedger
  operationId?: string
  ttlMs?: number
  /**
   * Optional flag indicating the non-subscribed user's free daily quota is already exhausted.
   * When true and available credits are also insufficient, returns HTTP 402 `insufficient_credits`.
   */
  freeDailyQuotaExhausted?: boolean
}

export type PlanARouteDecision =
  | {
      mode: 'credits'
      allowed: true
      operationId: string
      cost: number
      remaining: number
      commit: (actualCost?: number) => Promise<CommitCreditsResult>
      release: (reason?: string) => Promise<void>
    }
  | {
      mode: 'credits'
      allowed: false
      httpStatus: 402
      code: 'insufficient_credits'
      required: number
      available: number
    }
  | {
      mode: 'free_daily_quota'
      allowed: true
    }

/**
 * Plan A (Single-Pool Credits-First) router:
 * - Signed-in paid users spend directly from their Credits Ledger (FIFO: expiring subscription
 *   pool first, then permanent top-up packs) and receive HTTP 402 `insufficient_credits` when depleted.
 * - Signed-in non-subscribed users who hold spendable credits (e.g. `welcomeCredits` or one-time
 *   top-up packs) spend from their Credits Ledger first, falling back to `free_daily_quota` when
 *   their credit balance cannot cover `cost` (or returning HTTP 402 if `freeDailyQuotaExhausted` is true).
 * - Anonymous guests (`accountId: null`) fall through to the app's free daily quota.
 */
export async function resolvePlanAQuotaOrCredits(
  input: PlanARouteInput,
): Promise<PlanARouteDecision> {
  const accountId = input.accountId?.trim() || null
  if (!accountId) {
    return { mode: 'free_daily_quota', allowed: true }
  }
  const cost = Math.max(1, Math.floor(input.cost))
  const operationId =
    input.operationId?.trim() ||
    `op_${input.action}_${crypto.randomUUID().replace(/-/g, '')}`
  try {
    const reservation = await input.ledger.reserve({
      operationId,
      accountId,
      feature: input.action,
      amount: cost,
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    })
    const snapshot = await input.ledger.getBalance(accountId)
    return {
      mode: 'credits',
      allowed: true,
      operationId: reservation.operationId,
      cost,
      remaining: snapshot.available,
      commit: (actualCost?: number) =>
        input.ledger.commit(
          reservation.operationId,
          actualCost !== undefined ? { actualAmount: actualCost } : undefined,
        ),
      release: async (reason?: string) => {
        await input.ledger.release(reservation.operationId, reason)
      },
    }
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (
      code === 'QUOTA_EXCEEDED' ||
      code === 'INSUFFICIENT_CREDITS' ||
      code === 'insufficient_credits'
    ) {
      if (!input.isPaidPlan && !input.freeDailyQuotaExhausted) {
        return { mode: 'free_daily_quota', allowed: true }
      }
      const snapshot = await input.ledger.getBalance(accountId)
      return {
        mode: 'credits',
        allowed: false,
        httpStatus: 402,
        code: 'insufficient_credits',
        required: cost,
        available: snapshot.available,
      }
    }
    throw err
  }
}

export interface WithCreditReservationInput<T> extends ReserveCreditsInput {
  /**
   * Optional callback computing actual credits to settle from the handler result.
   * When lower than the reserved `amount`, `ledger.commit` atomically refunds the delta.
   */
  resolveActualAmount?: (result: T) => number | undefined
  /** Optional metadata recorded on the settlement ledger entry. */
  commitMetadata?: Record<string, unknown>
  /** Reason recorded if `fn` throws and the reservation is released (default: 'execution_failed'). */
  releaseReason?: string
}

export interface WithCreditReservationResult<T> {
  result: T
  reservation: CreditReservation
  commit: CommitCreditsResult
}

/**
 * Atomic reserve -> execute -> settle/refund helper for `CreditsLedger`.
 * Guarantees `ledger.release(operationId)` is invoked on any handler error without
 * masking the original exception, and settles actual usage (with automatic unused-delta
 * refund when `resolveActualAmount` returns a lower cost) on success.
 */
export async function withCreditReservation<T>(
  ledger: CreditsLedger,
  input: WithCreditReservationInput<T>,
  fn: (reservation: CreditReservation) => Promise<T>,
): Promise<WithCreditReservationResult<T>> {
  const reservation = await ledger.reserve({
    operationId: input.operationId,
    accountId: input.accountId,
    feature: input.feature,
    amount: input.amount,
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  })

  let result: T
  let actualAmount: number | undefined
  try {
    result = await fn(reservation)
    if (input.resolveActualAmount) {
      actualAmount = input.resolveActualAmount(result)
    }
  } catch (err) {
    try {
      await ledger.release(reservation.operationId, input.releaseReason ?? 'execution_failed')
    } catch {
      // preserve original handler error
    }
    throw err
  }

  const commit = await ledger.commit(reservation.operationId, {
    ...(actualAmount !== undefined ? { actualAmount } : {}),
    ...(input.commitMetadata ? { metadata: input.commitMetadata } : {}),
  })
  return { result, reservation, commit }
}

const FREE_PLAN_SLUGS = new Set(['', 'free', 'anon', 'anonymous', 'guest', 'none'])
const ACTIVE_SUBSCRIPTION_STATUSES = new Set(['active', 'trialing'])

export interface PaidQuotaBypassInput {
  /** Paid/Pro flag from account record (boolean or SQLite 0/1 integer). */
  pro?: boolean | number | null
  /** Explicit paid plan flag alias. */
  isPaid?: boolean | null
  /** Current plan slug (e.g. `'free'`, `'pro_monthly'`, `'lifetime'`). */
  plan?: string | null
  /** Optional subscription status (e.g. `'active'`, `'trialing'`, `'canceled'`). */
  subscriptionStatus?: string | null
  /** Active time-boxed one-time pass (e.g. 24h / lifetime pass). */
  hasActivePass?: boolean | null
  /** Available spendable credits balance (subscription pool + permanent top-up packs). */
  availableCredits?: number | null
  /** Minimum credits required to bypass free quota (default: `1`). */
  minCreditsRequired?: number
}

/**
 * Immediate post-upgrade / paid-entitlement quota bypass predicate (`mem-5b5d67d074a1`).
 * Ensures upgraded subscribers, active pass holders, and users with spendable credit packs
 * immediately bypass free daily/anonymous caps while strictly allowlisting subscription
 * statuses (`active` | `trialing`) whenever a non-empty status is present.
 */
export function hasPaidQuotaBypass(input: PaidQuotaBypassInput | null | undefined): boolean {
  if (!input) return false

  if (input.hasActivePass === true) return true

  const minCredits =
    typeof input.minCreditsRequired === 'number' &&
    Number.isFinite(input.minCreditsRequired) &&
    input.minCreditsRequired > 0
      ? Math.floor(input.minCreditsRequired)
      : 1
  if (
    typeof input.availableCredits === 'number' &&
    Number.isFinite(input.availableCredits) &&
    input.availableCredits >= minCredits
  ) {
    return true
  }

  const status =
    typeof input.subscriptionStatus === 'string'
      ? input.subscriptionStatus.trim().toLowerCase()
      : ''
  const normalizedPlan = typeof input.plan === 'string' ? input.plan.trim().toLowerCase() : ''

  if (status) {
    if (!ACTIVE_SUBSCRIPTION_STATUSES.has(status)) {
      return false
    }
    return normalizedPlan ? !FREE_PLAN_SLUGS.has(normalizedPlan) : true
  }

  if (input.pro === true || input.pro === 1 || input.isPaid === true) {
    return true
  }

  if (normalizedPlan && !FREE_PLAN_SLUGS.has(normalizedPlan)) {
    return true
  }

  return false
}
