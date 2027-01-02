import { AisaasError, canonicalJson, sha256Hex } from '@aisaaskit/core'
import type { IdempotencyBackingStore } from './adapters.js'

export interface PageQueryParams {
  limit?: number
  cursor?: string
  maxLimit?: number
}

export interface PageResult<T> {
  items: T[]
  nextCursor: string | null
  hasMore: boolean
}

export function clampPageLimit(limit: number | undefined, defaultLimit = 20, maxLimit = 100): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) {
    return defaultLimit
  }
  return Math.min(Math.floor(limit), maxLimit)
}

export function encodeCursor(payload: Record<string, string | number>): string {
  const json = JSON.stringify(payload)
  const bytes = new TextEncoder().encode(json)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function decodeCursor<T extends Record<string, string | number>>(cursor: string): T {
  try {
    const base64 = cursor.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes))
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Cursor must decode to object')
    }
    return parsed as T
  } catch {
    throw new AisaasError('VALIDATION_ERROR', 'Invalid pagination cursor')
  }
}

export function buildPageResult<T>(
  rowsPlusOne: readonly T[],
  limit: number,
  cursorForItem: (item: T) => Record<string, string | number>,
): PageResult<T> {
  const hasMore = rowsPlusOne.length > limit
  const items = hasMore ? rowsPlusOne.slice(0, limit) : [...rowsPlusOne]
  const nextCursor =
    hasMore && items.length > 0 ? encodeCursor(cursorForItem(items[items.length - 1])) : null
  return { items, nextCursor, hasMore }
}

/**
 * Owner/tenant filter helper: enforces owner isolation on records.
 */
export function filterByOwner<T extends Record<string, unknown>>(
  rows: readonly T[],
  ownerKey: string,
  ownerField: keyof T = 'ownerKey' as keyof T,
): T[] {
  if (!ownerKey) {
    throw new AisaasError('FORBIDDEN', 'ownerKey is required for scoped queries')
  }
  return rows.filter((row) => row[ownerField] === ownerKey)
}

export interface IdempotencyRecord<TResult = unknown> {
  key: string
  payloadHash: string
  result: TResult
  createdAtMs: number
}

export interface IdempotencyStoreOptions {
  /** Lease TTL in seconds for cross-isolate atomic `claim()` locks (default: `60`). */
  claimTtlSeconds?: number
}

const DEFAULT_CLAIM_TTL_SECONDS = 60

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Payload-aware idempotency store with concurrent in-flight & cross-isolate claim guard:
 * - Same key + same payload (stored or in-flight) -> returns single execution result without re-running `fn()`.
 * - Same key + different payload (stored or in-flight) -> throws `IDEMPOTENCY_CONFLICT`.
 */
export class IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>()
  private readonly inflight = new Map<
    string,
    { payloadHash: string; promise: Promise<unknown> }
  >()
  private readonly claimTtlSeconds: number

  constructor(
    private readonly backingStore?: IdempotencyBackingStore,
    options?: IdempotencyStoreOptions,
  ) {
    this.claimTtlSeconds = Math.max(
      1,
      Math.floor(options?.claimTtlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS),
    )
  }

  private assertMatchingPayload(
    expectedHash: string,
    actualHash: string,
    scope: string,
    idempotencyKey: string,
  ): void {
    if (expectedHash !== actualHash) {
      throw new AisaasError(
        'IDEMPOTENCY_CONFLICT',
        `Idempotency key "${idempotencyKey}" already used with a different payload`,
        { details: { scope, idempotencyKey } },
      )
    }
  }

  async execute<TResult>(
    scope: string,
    idempotencyKey: string,
    payload: unknown,
    fn: () => Promise<TResult>,
  ): Promise<{ result: TResult; replayed: boolean }> {
    const compositeKey = `${scope}:${idempotencyKey}`
    const payloadHash = sha256Hex(canonicalJson(payload))

    const activeBeforeRead = this.inflight.get(compositeKey)
    if (activeBeforeRead) {
      this.assertMatchingPayload(activeBeforeRead.payloadHash, payloadHash, scope, idempotencyKey)
      const shared = (await activeBeforeRead.promise) as TResult
      return { result: shared, replayed: true }
    }

    const existing = this.backingStore
      ? await this.backingStore.get<TResult>(compositeKey)
      : this.records.get(compositeKey)

    if (existing) {
      this.assertMatchingPayload(existing.payloadHash, payloadHash, scope, idempotencyKey)
      return { result: existing.result as TResult, replayed: true }
    }

    // Re-check inflight after async backingStore.get() in case a same-isolate caller claimed the key
    const activeAfterRead = this.inflight.get(compositeKey)
    if (activeAfterRead) {
      this.assertMatchingPayload(activeAfterRead.payloadHash, payloadHash, scope, idempotencyKey)
      const shared = (await activeAfterRead.promise) as TResult
      return { result: shared, replayed: true }
    }

    const hasAtomicClaim =
      this.backingStore !== undefined && typeof this.backingStore.claim === 'function'

    if (hasAtomicClaim) {
      const store = this.backingStore!
      const deadlineMs = Date.now() + this.claimTtlSeconds * 1000
      let delayMs = 5

      while (true) {
        const activeNow = this.inflight.get(compositeKey)
        if (activeNow) {
          this.assertMatchingPayload(activeNow.payloadHash, payloadHash, scope, idempotencyKey)
          const shared = (await activeNow.promise) as TResult
          return { result: shared, replayed: true }
        }

        const claimPromise = (async (): Promise<
          { kind: 'executed'; result: TResult } | { kind: 'wait' }
        > => {
          const claimStatus = await store.claim!(compositeKey, this.claimTtlSeconds)
          if (claimStatus !== 'claimed') {
            return { kind: 'wait' }
          }
          try {
            const result = await fn()
            const record: IdempotencyRecord<TResult> = {
              key: compositeKey,
              payloadHash,
              result,
              createdAtMs: Date.now(),
            }
            await store.set(compositeKey, record)
            return { kind: 'executed', result }
          } catch (err) {
            if (typeof store.releaseClaim === 'function') {
              await store.releaseClaim(compositeKey)
            }
            throw err
          }
        })()

        // Guard same-isolate callers arriving during claim + fn execution
        const unwrappedForInflight = claimPromise.then(async (outcome) => {
          if (outcome.kind === 'executed') {
            return outcome.result
          }
          const settled = await store.get<TResult>(compositeKey)
          if (settled) return settled.result
          throw new AisaasError(
            'INTERNAL_ERROR',
            `Idempotency key "${idempotencyKey}" is currently claimed by another worker`,
          )
        })
        // Attach no-op rejection handler so unwrappedForInflight never triggers unhandledRejection
        unwrappedForInflight.catch(() => {})
        this.inflight.set(compositeKey, { payloadHash, promise: unwrappedForInflight })

        let outcome: { kind: 'executed'; result: TResult } | { kind: 'wait' }
        try {
          outcome = await claimPromise
        } finally {
          const current = this.inflight.get(compositeKey)
          if (current?.promise === unwrappedForInflight) {
            this.inflight.delete(compositeKey)
          }
        }

        if (outcome.kind === 'executed') {
          return { result: outcome.result, replayed: false }
        }

        // Another isolate holds the claim or already wrote the result
        const settled = await store.get<TResult>(compositeKey)
        if (settled) {
          this.assertMatchingPayload(settled.payloadHash, payloadHash, scope, idempotencyKey)
          return { result: settled.result, replayed: true }
        }

        if (Date.now() >= deadlineMs) {
          throw new AisaasError(
            'INTERNAL_ERROR',
            `Timed out waiting for concurrent idempotency execution of "${idempotencyKey}"`,
            { details: { scope, idempotencyKey } },
          )
        }

        await sleepMs(delayMs)
        delayMs = Math.min(50, delayMs * 2)

        const settledAfterWait = await store.get<TResult>(compositeKey)
        if (settledAfterWait) {
          this.assertMatchingPayload(
            settledAfterWait.payloadHash,
            payloadHash,
            scope,
            idempotencyKey,
          )
          return { result: settledAfterWait.result, replayed: true }
        }
      }
    }

    const executionPromise = (async (): Promise<TResult> => {
      const result = await fn()
      const record: IdempotencyRecord<TResult> = {
        key: compositeKey,
        payloadHash,
        result,
        createdAtMs: Date.now(),
      }
      if (this.backingStore) {
        await this.backingStore.set(compositeKey, record)
      } else {
        this.records.set(compositeKey, record)
      }
      return result
    })()

    // Synchronously claim the compositeKey before yielding control to the event loop
    this.inflight.set(compositeKey, { payloadHash, promise: executionPromise })

    try {
      const result = await executionPromise
      return { result, replayed: false }
    } finally {
      const current = this.inflight.get(compositeKey)
      if (current?.promise === executionPromise) {
        this.inflight.delete(compositeKey)
      }
    }
  }
}
