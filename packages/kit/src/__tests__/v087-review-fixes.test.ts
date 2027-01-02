import { describe, expect, it, vi } from 'vitest'
import {
  createNodeSqliteAdapter,
  createSqlIdempotencyStore,
  type SqlDatabaseAdapter,
} from '../adapters.js'
import { resolveClientEntitlementState } from '../billing-ui.js'
import {
  isPrivateOrReservedIp,
  serveRangedAsset,
  serveRangeResponse,
  type RangedR2ObjectLike,
} from '../edge.js'

describe('v0.8.7 adversarial review SDK P1 fixes', () => {
  describe('SDK P1-1: isPrivateOrReservedIp leading-zero octal check scoped to dotted-quad IPv4', () => {
    it('does not falsely block legitimate public domains starting with or containing 0-prefixed labels', () => {
      expect(isPrivateOrReservedIp('01.ai')).toBe(false)
      expect(isPrivateOrReservedIp('www.01.ai')).toBe(false)
      expect(isPrivateOrReservedIp('api.07media.com')).toBe(false)
      expect(isPrivateOrReservedIp('cdn.08studio.dev')).toBe(false)
      expect(isPrivateOrReservedIp('1.0.0.1')).toBe(false)
      expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false)
    })

    it('still blocks dotted-quad IPv4 with leading-zero octal segments and obfuscated private IPs', () => {
      expect(isPrivateOrReservedIp('012.0.0.1')).toBe(true)
      expect(isPrivateOrReservedIp('0177.0.0.1')).toBe(true)
      expect(isPrivateOrReservedIp('127.0.0.01')).toBe(true)
      expect(isPrivateOrReservedIp('10.0.0.01')).toBe(true)
      expect(isPrivateOrReservedIp('0x7f.0.0.1')).toBe(true)
      expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true)
    })
  })

  describe('SDK P1-2: serveRangedAsset / serveRangeResponse RFC 9110 fallback & zero-buffer HEAD/Blob 206', () => {
    const sampleBytes = new TextEncoder().encode('0123456789ABCDEF') // 16 bytes

    it('falls back to 200 full representation for multi-range and non-bytes units, while returning 416 for unsatisfiable ranges', async () => {
      // Multi-range -> 200 full body
      const multiRangeRes = await serveRangedAsset(
        new Request('https://example.com/hero.mp4', { headers: { Range: 'bytes=0-3, 6-9' } }),
        sampleBytes,
      )
      expect(multiRangeRes.status).toBe(200)
      expect(multiRangeRes.headers.get('content-length')).toBe('16')
      expect(await multiRangeRes.text()).toBe('0123456789ABCDEF')

      // Non-bytes unit -> 200 full body
      const nonBytesRes = await serveRangedAsset(
        new Request('https://example.com/hero.mp4', { headers: { Range: 'items=0-5' } }),
        sampleBytes,
      )
      expect(nonBytesRes.status).toBe(200)
      expect(await nonBytesRes.text()).toBe('0123456789ABCDEF')

      // serveRangeResponse also follows RFC 9110 200 fallback vs 416
      const syncMulti = serveRangeResponse(sampleBytes, 'bytes=0-1, 4-5')
      expect(syncMulti.status).toBe(200)
      expect(await syncMulti.text()).toBe('0123456789ABCDEF')

      const syncUnit = serveRangeResponse(sampleBytes, 'chars=0-4')
      expect(syncUnit.status).toBe(200)

      // Out-of-bounds single byte range -> 416
      const oobRes = await serveRangedAsset(
        new Request('https://example.com/hero.mp4', { headers: { Range: 'bytes=100-200' } }),
        sampleBytes,
      )
      expect(oobRes.status).toBe(416)
      expect(oobRes.headers.get('content-range')).toBe('bytes */16')
    })

    it('reads Blob.size and R2ObjectLike.size directly on HEAD without calling arrayBuffer(), and slices Blob on 206', async () => {
      const blob = new Blob([sampleBytes], { type: 'video/mp4' })
      const blobArrayBufferSpy = vi.spyOn(blob, 'arrayBuffer')
      const blobSliceSpy = vi.spyOn(blob, 'slice')

      const headBlobRes = await serveRangedAsset(
        new Request('https://example.com/hero.mp4', { method: 'HEAD' }),
        blob,
      )
      expect(headBlobRes.status).toBe(200)
      expect(headBlobRes.headers.get('content-length')).toBe('16')
      expect(headBlobRes.headers.get('content-type')).toBe('video/mp4')
      expect(blobArrayBufferSpy).not.toHaveBeenCalled()

      const rangeBlobRes = await serveRangedAsset(
        new Request('https://example.com/hero.mp4', { headers: { Range: 'bytes=2-5' } }),
        blob,
      )
      expect(rangeBlobRes.status).toBe(206)
      expect(rangeBlobRes.headers.get('content-range')).toBe('bytes 2-5/16')
      expect(rangeBlobRes.headers.get('content-length')).toBe('4')
      expect(await rangeBlobRes.text()).toBe('2345')
      expect(blobSliceSpy).toHaveBeenCalledWith(2, 6)
      expect(blobArrayBufferSpy).not.toHaveBeenCalled()

      const r2ArrayBufferSpy = vi.fn(async () => {
        throw new Error('HEAD must never buffer R2ObjectLike via arrayBuffer()')
      })
      const fakeR2Obj: RangedR2ObjectLike = {
        size: 4096,
        httpMetadata: { contentType: 'video/mp4', cacheControl: 'public, max-age=3600' },
        httpEtag: '"r2-etag"',
        arrayBuffer: r2ArrayBufferSpy,
      }
      const headR2Res = await serveRangedAsset(
        new Request('https://example.com/video.mp4', { method: 'HEAD' }),
        fakeR2Obj,
      )
      expect(headR2Res.status).toBe(200)
      expect(headR2Res.headers.get('content-length')).toBe('4096')
      expect(headR2Res.headers.get('etag')).toBe('"r2-etag"')
      expect(r2ArrayBufferSpy).not.toHaveBeenCalled()
    })
  })

  describe('SDK P1-3: createSqlIdempotencyStore.releaseClaim prefix match protects committed records', () => {
    it('deletes pending claim rows but never deletes committed JSON containing the pending prefix substring', async () => {
      const calls: Array<{ sql: string; params: readonly unknown[] }> = []
      const mockSql: SqlDatabaseAdapter = {
        dialect: 'sqlite',
        async first() {
          return null
        },
        async all() {
          return []
        },
        async run(sql, params = []) {
          calls.push({ sql, params })
          return { changes: 1 }
        },
        async batch() {},
      }
      const mockStore = createSqlIdempotencyStore(mockSql)
      await mockStore.releaseClaim!('scope:k1')
      expect(calls[0]!.sql).toContain('substr(result_json, 1, 31) = ?')

      // Real SQLite verification using node:sqlite when available (Node 22+)
      let DatabaseSync: (new (path: string) => {
        prepare: (sql: string) => {
          all: (...params: unknown[]) => unknown[]
          get: (...params: unknown[]) => unknown
          run: (...params: unknown[]) => { changes?: number | bigint }
        }
        exec: (sql: string) => void
        close: () => void
      }) | null = null
      try {
        const mod = await import('node:sqlite')
        DatabaseSync = mod.DatabaseSync as typeof DatabaseSync
      } catch {
        DatabaseSync = null
      }

      if (DatabaseSync) {
        const db = new DatabaseSync(':memory:')
        try {
          const adapter = createNodeSqliteAdapter(db)
          const store = createSqlIdempotencyStore(adapter)
          await store.init()

          // 1. Committed record whose serialized JSON embeds the pending marker as a substring
          await store.set('scope:committed', {
            key: 'scope:committed',
            payloadHash: 'hash-1',
            result: { note: 'contains __AISAAS_IDEMPOTENCY_PENDING__:999999 inside payload' },
            createdAtMs: Date.now(),
          })
          await store.releaseClaim!('scope:committed')
          const stillPresent = await store.get<{ note: string }>('scope:committed')
          expect(stillPresent).not.toBeNull()
          expect(stillPresent?.result.note).toContain('__AISAAS_IDEMPOTENCY_PENDING__:')

          // 2. Actual pending claim row IS deleted by releaseClaim
          expect(await store.claim!('scope:pending', 60)).toBe('claimed')
          await store.releaseClaim!('scope:pending')
          expect(await store.claim!('scope:pending', 60)).toBe('claimed')
        } finally {
          db.close()
        }
      }
    })
  })

  describe('SDK P1-4: resolveClientEntitlementState Lifetime/pro precedence, credits_pack exclusion & bucketed guard', () => {
    it('preserves Lifetime and pro:true entitlements even when an older subscription is canceled', () => {
      const lifetimeWithCanceledSub = resolveClientEntitlementState({
        effective_plan: 'lifetime',
        subscription: { plan: 'pro', status: 'canceled' },
      })
      expect(lifetimeWithCanceledSub.effectivePlan).toBe('lifetime')
      expect(lifetimeWithCanceledSub.isPaidSubscriber).toBe(true)
      expect(lifetimeWithCanceledSub.canBypassFreeQuota).toBe(true)

      const proFlagWithCanceledSub = resolveClientEntitlementState({
        pro: true,
        subscription: { plan: 'pro', status: 'canceled' },
      })
      expect(proFlagWithCanceledSub.effectivePlan).toBe('pro')
      expect(proFlagWithCanceledSub.isPaidSubscriber).toBe(true)
      expect(proFlagWithCanceledSub.canBypassFreeQuota).toBe(true)

      // Without Lifetime/pro:true, canceled subscription still downgrades to free
      const downgraded = resolveClientEntitlementState({
        active_plan: 'pro',
        subscription: { plan: 'pro', status: 'canceled' },
      })
      expect(downgraded.effectivePlan).toBe('free')
      expect(downgraded.isPaidSubscriber).toBe(false)
    })

    it('excludes credits_pack from subscription state and requires paidAvailable > 0 when bucket breakdown exists', () => {
      const packUserWithWelcomeOnly = resolveClientEntitlementState({
        plan: 'credits_pack',
        credits: {
          monthly_credits: 0,
          topup_credits: 0,
          welcome_credits: 20,
          total_available: 20,
          has_net_paid_credits: true,
        },
      })
      expect(packUserWithWelcomeOnly.effectivePlan).toBe('free')
      expect(packUserWithWelcomeOnly.isPaidSubscriber).toBe(false)
      expect(packUserWithWelcomeOnly.bucketedCredits.paidAvailable).toBe(0)
      expect(packUserWithWelcomeOnly.canBypassFreeQuota).toBe(false)

      const packUserWithPaidTopup = resolveClientEntitlementState({
        plan: 'credits_pack',
        credits: {
          monthly_credits: 0,
          topup_credits: 50,
          welcome_credits: 20,
          total_available: 70,
          has_net_paid_credits: true,
        },
      })
      expect(packUserWithPaidTopup.effectivePlan).toBe('free')
      expect(packUserWithPaidTopup.isPaidSubscriber).toBe(false)
      expect(packUserWithPaidTopup.bucketedCredits.paidAvailable).toBe(50)
      expect(packUserWithPaidTopup.canBypassFreeQuota).toBe(true)
    })
  })
})
