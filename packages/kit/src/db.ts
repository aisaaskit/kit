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

/**
 * Payload-aware idempotency store with concurrent in-flight claim guard:
 * - Same key + same payload (stored or in-flight) -> returns single execution result without re-running `fn()`.
 * - Same key + different payload (stored or in-flight) -> throws `IDEMPOTENCY_CONFLICT`.
 */
export class IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>()
  private readonly inflight = new Map<
    string,
    { payloadHash: string; promise: Promise<unknown> }
  >()

  constructor(private readonly backingStore?: IdempotencyBackingStore) {}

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

    // Re-check inflight after async backingStore.get() in case a concurrent caller claimed the key
    const activeAfterRead = this.inflight.get(compositeKey)
    if (activeAfterRead) {
      this.assertMatchingPayload(activeAfterRead.payloadHash, payloadHash, scope, idempotencyKey)
      const shared = (await activeAfterRead.promise) as TResult
      return { result: shared, replayed: true }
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
