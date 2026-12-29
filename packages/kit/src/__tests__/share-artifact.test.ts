import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { D1DatabaseLike, D1PreparedStatementLike } from '../adapters.js'
import {
  SHARE_ARTIFACTS_MIGRATION_SQL,
  buildShareArtifactsSchemaStatements,
  createShareArtifactRoutes,
  createShareArtifactStore,
  escapeShareHtml,
  generateShareToken,
  hashShareToken,
} from '../share-artifact.js'
import type { HonoContextLike } from '../http.js'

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

describe('@aisaaskit/kit/share-artifact', () => {
  let d1: D1DatabaseLike
  let sqliteDb: NodeSqliteDatabase
  let closeDb: () => void

  beforeEach(async () => {
    const setup = await createMockD1OverSqlite()
    d1 = setup.d1
    sqliteDb = setup.db
    closeDb = setup.close
    sqliteDb.exec(SHARE_ARTIFACTS_MIGRATION_SQL)
  })

  afterEach(() => {
    closeDb()
  })

  it('creates schema idempotently and stores only SHA-256 token_hash (never plaintext token)', async () => {
    expect(() => sqliteDb.exec(SHARE_ARTIFACTS_MIGRATION_SQL)).not.toThrow()
    expect(buildShareArtifactsSchemaStatements('sqlite').length).toBeGreaterThanOrEqual(4)
    expect(buildShareArtifactsSchemaStatements('mysql')[0]).toContain('VARCHAR(128)')

    const store = createShareArtifactStore(d1)
    const created = await store.create({
      kind: 'ad_mockup',
      title: 'Q1 Paid Social Carousel',
      payload: { slides: 3, format: '4:5' },
      whiteLabel: true,
      createdBy: 'usr_agency_1',
      ttlSec: 3600,
      now: '2026-12-26T00:00:00.000Z',
    })

    expect(created.token).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(created.artifact.status).toBe('pending_approval')
    expect(created.artifact.whiteLabel).toBe(true)
    expect(created.artifact.viewCount).toBe(0)

    const rawRow = sqliteDb
      .prepare('SELECT token_hash, white_label FROM share_artifacts WHERE id = ?')
      .get(created.artifact.id) as { token_hash: string; white_label: number }
    expect(rawRow.token_hash).toBe(await hashShareToken(created.token))
    expect(rawRow.token_hash).not.toBe(created.token)
    expect(rawRow.white_label).toBe(1)
  })

  it('tracks view counts, records client reviews, supports revoke and purgeExpired', async () => {
    const store = createShareArtifactStore(d1)
    const { token, artifact } = await store.create({
      kind: 'compliance_report',
      title: 'Storefront Audit #42',
      payload: { score: 88, findings: [] },
      createdBy: 'usr_1',
      ttlSec: 3600,
      now: '2026-12-26T10:00:00.000Z',
    })

    // First and second views increment viewCount
    const view1 = await store.getByToken(token, { now: '2026-12-26T10:05:00.000Z' })
    expect(view1?.viewCount).toBe(1)
    const view2 = await store.getByToken(token, { now: '2026-12-26T10:06:00.000Z' })
    expect(view2?.viewCount).toBe(2)

    // Client requests changes first, then approves
    const changesRes = await store.recordReview({
      token,
      decision: 'changes_requested',
      reviewerName: 'Taylor Client',
      reviewerEmail: 'Taylor@Brand.example',
      comment: 'Swap headline on slide 2',
      now: '2026-12-26T10:10:00.000Z',
    })
    expect(changesRes.artifact.status).toBe('changes_requested')
    expect(changesRes.review.reviewerEmail).toBe('taylor@brand.example')
    expect(changesRes.artifact.reviews).toHaveLength(1)

    const approveRes = await store.recordReview({
      token,
      decision: 'approved',
      reviewerName: 'Taylor Client',
      comment: 'Looks great now!',
      now: '2026-12-26T10:20:00.000Z',
    })
    expect(approveRes.artifact.status).toBe('approved')
    expect(approveRes.artifact.reviews).toHaveLength(2)

    // After expiration, getByToken transitions to expired and recordReview throws 410
    const expiredView = await store.getByToken(token, { now: '2026-12-26T12:00:00.000Z' })
    expect(expiredView?.status).toBe('expired')
    expect(expiredView?.viewCount).toBe(2) // does not increment after expiry

    await expect(
      store.recordReview({
        token,
        decision: 'approved',
        reviewerName: 'Late Reviewer',
        now: '2026-12-26T12:01:00.000Z',
      }),
    ).rejects.toThrow(/expired/i)

    // Second artifact revoked by owner
    const second = await store.create({
      kind: 'ad_mockup',
      title: 'Revocable Link',
      payload: { v: 1 },
      createdBy: 'usr_1',
      ttlSec: 86400,
      now: '2026-12-26T10:00:00.000Z',
    })
    // Wrong owner cannot revoke
    expect(await store.revoke({ id: second.artifact.id, createdBy: 'usr_other' })).toEqual({
      revoked: false,
    })
    expect(await store.revoke({ id: second.artifact.id, createdBy: 'usr_1' })).toEqual({
      revoked: true,
    })
    expect(await store.getByToken(second.token)).toBeNull()

    // Active third artifact must survive purgeExpired
    const active = await store.create({
      kind: 'ad_mockup',
      title: 'Still Active',
      payload: { v: 2 },
      ttlSec: 86400,
      now: '2026-12-26T10:00:00.000Z',
    })

    const purged = await store.purgeExpired({ now: '2026-12-26T12:30:00.000Z' })
    expect(purged.deletedCount).toBe(2)
    expect(await store.getById(artifact.id)).toBeNull()
    expect(await store.getById(second.artifact.id)).toBeNull()
    expect(await store.getById(active.artifact.id)).not.toBeNull()
  })

  it('createShareArtifactRoutes handles POST /api/share, GET /api/share/:token, POST /api/share/:token/review with Zod validation & Hono mount', async () => {
    const routes = createShareArtifactRoutes<{ DB: D1DatabaseLike }>({
      db: (env) => env.DB,
      buildShareUrl: (token) => `https://app.example.com/r/${token}`,
      escapeResponseText: true,
      authorizeCreate: async (req) => {
        if (req.headers.get('authorization') === 'Bearer secret_creator') {
          return { allowed: true, createdBy: 'usr_creator' }
        }
        return { allowed: false, status: 401, message: 'Sign in required' }
      },
    })

    const postHandlers = new Map<string, (c: HonoContextLike<{ DB: D1DatabaseLike }>) => Promise<Response>>()
    const getHandlers = new Map<string, (c: HonoContextLike<{ DB: D1DatabaseLike }>) => Promise<Response>>()
    routes.mount({
      post(path, handler) {
        postHandlers.set(path, handler as (c: HonoContextLike<{ DB: D1DatabaseLike }>) => Promise<Response>)
      },
      get(path, handler) {
        getHandlers.set(path, handler as (c: HonoContextLike<{ DB: D1DatabaseLike }>) => Promise<Response>)
      },
    })

    expect([...postHandlers.keys()].sort()).toEqual(['/api/share', '/api/share/:token/review'])
    expect([...getHandlers.keys()]).toEqual(['/api/share/:token'])

    // 1. Unauthorized POST /api/share -> 401
    const unauth = await routes.handleRequest(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'report', title: 'Test', payload: {} }),
      }),
      { DB: d1 },
    )
    expect(unauth?.status).toBe(401)
    expect(unauth?.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(unauth?.headers.get('cache-control')).toBe('no-store')

    // 2. Invalid Zod payload -> 400
    const invalid = await routes.handleRequest(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer secret_creator',
        },
        body: JSON.stringify({ kind: 'bad kind!', title: '', payload: {} }),
      }),
      { DB: d1 },
    )
    expect(invalid?.status).toBe(400)

    // 3. Valid POST /api/share -> 201 + shareUrl + HTML-escaped title
    const createdRes = await postHandlers.get('/api/share')!({
      req: {
        raw: new Request('https://app.example.com/api/share', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer secret_creator',
          },
          body: JSON.stringify({
            kind: 'ad_mockup',
            title: '<script>alert(1)</script> Launch Pack',
            payload: { campaign: 'spring' },
            whiteLabel: true,
          }),
        }),
      },
      env: { DB: d1 },
    })
    expect(createdRes.status).toBe(201)
    const createdBody = (await createdRes.json()) as {
      ok: boolean
      token: string
      shareUrl: string
      artifact: { title: string; createdBy: string }
    }
    expect(createdBody.ok).toBe(true)
    expect(createdBody.shareUrl).toBe(`https://app.example.com/r/${createdBody.token}`)
    expect(createdBody.artifact.createdBy).toBe('usr_creator')
    expect(createdBody.artifact.title).toBe(escapeShareHtml('<script>alert(1)</script> Launch Pack'))

    // 4. GET /api/share/:token -> 200
    const getRes = await getHandlers.get('/api/share/:token')!({
      req: { raw: new Request(`https://app.example.com/api/share/${createdBody.token}`) },
      env: { DB: d1 },
    })
    expect(getRes.status).toBe(200)
    const getBody = (await getRes.json()) as { ok: boolean; artifact: { viewCount: number } }
    expect(getBody.artifact.viewCount).toBe(1)

    // 5. POST /api/share/:token/review -> invalid email 400, then valid approval 200
    const badReview = await postHandlers.get('/api/share/:token/review')!({
      req: {
        raw: new Request(`https://app.example.com/api/share/${createdBody.token}/review`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            decision: 'approved',
            reviewerName: 'Alex',
            reviewerEmail: 'not-an-email',
          }),
        }),
      },
      env: { DB: d1 },
    })
    expect(badReview.status).toBe(400)

    const goodReview = await postHandlers.get('/api/share/:token/review')!({
      req: {
        raw: new Request(`https://app.example.com/api/share/${createdBody.token}/review`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            decision: 'approved',
            reviewerName: '<b>Alex</b>',
            reviewerEmail: 'alex@client.example',
            comment: 'Ship it <now>!',
          }),
        }),
      },
      env: { DB: d1 },
    })
    expect(goodReview.status).toBe(200)
    const reviewBody = (await goodReview.json()) as {
      ok: boolean
      review: { reviewerName: string; comment: string }
      artifact: { status: string }
    }
    expect(reviewBody.artifact.status).toBe('approved')
    expect(reviewBody.review.reviewerName).toBe('&lt;b&gt;Alex&lt;/b&gt;')
    expect(reviewBody.review.comment).toBe('Ship it &lt;now&gt;!')

    // 6. Unknown token -> 404
    const notFound = await routes.handleRequest(
      new Request('https://app.example.com/api/share/nonexistent_token_1234567890'),
      { DB: d1 },
    )
    expect(notFound?.status).toBe(404)
  })

  it('P0-1 & P0-2: fails closed on POST /api/share, blocks forged id/createdBy & empty createdBy revoke, strips PII on GET, and minimizes 410 EXPIRED', async () => {
    // 1. Omitting authorizeCreate without allowAnonymousCreate fails closed with 403 create_authorization_required
    const closedRoutes = createShareArtifactRoutes({ db: d1 })
    const blockedCreate = await closedRoutes.handleRequest(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'report', title: 'Leak', payload: { secret: 1 } }),
      }),
    )
    expect(blockedCreate?.status).toBe(403)
    const blockedBody = (await blockedCreate!.json()) as { ok: boolean; error: string; code: string }
    expect(blockedBody.ok).toBe(false)
    expect(blockedBody.error).toBe('create_authorization_required')

    // 2. Explicit allowAnonymousCreate: true works, but strips forged id and createdBy
    const anonRoutes = createShareArtifactRoutes({
      db: d1,
      allowAnonymousCreate: true,
      allowWhiteLabel: false,
      maxTtlSec: 3600,
    })
    const forgedCreate = await anonRoutes.handleRequest(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'shr_forged_attacker_id',
          createdBy: 'usr_victim_admin',
          kind: 'report',
          title: 'Test',
          payload: { secret: 'top-secret' },
        }),
      }),
    )
    expect(forgedCreate?.status).toBe(201)
    const forgedBody = (await forgedCreate!.json()) as {
      token: string
      artifact: { id: string; createdBy: string | null }
    }
    expect(forgedBody.artifact.id).not.toBe('shr_forged_attacker_id')
    expect(forgedBody.artifact.id).toMatch(/^shr_[A-Za-z0-9_-]{22}$/)
    expect(forgedBody.artifact.createdBy).toBeNull()

    // Route-level allowWhiteLabel: false rejects whiteLabel: true
    const wlRejected = await anonRoutes.handleRequest(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'report',
          title: 'WL',
          payload: {},
          whiteLabel: true,
        }),
      }),
    )
    expect(wlRejected?.status).toBe(403)

    // Route-level maxTtlSec rejects ttlSec > maxTtlSec and null (non-expiring)
    const ttlTooLong = await anonRoutes.handleRequest(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'report', title: 'Long', payload: {}, ttlSec: 7200 }),
      }),
    )
    expect(ttlTooLong?.status).toBe(400)

    const ttlNull = await anonRoutes.handleRequest(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'report', title: 'Forever', payload: {}, ttlSec: null }),
      }),
    )
    expect(ttlNull?.status).toBe(400)

    // 3. authorizeCreate returning { allowed: true } without createdBy NEVER falls back to client body createdBy
    const authRoutes = createShareArtifactRoutes({
      db: d1,
      authorizeCreate: () => ({ allowed: true }),
    })
    const authForged = await authRoutes.handleRequest(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'forged_2',
          createdBy: 'usr_spoofed',
          kind: 'report',
          title: 'Auth No CreatedBy',
          payload: {},
        }),
      }),
    )
    expect(authForged?.status).toBe(201)
    const authForgedBody = (await authForged!.json()) as {
      artifact: { id: string; createdBy: string | null }
    }
    expect(authForgedBody.artifact.id).not.toBe('forged_2')
    expect(authForgedBody.artifact.createdBy).toBeNull()

    // 4. store.revoke with empty/whitespace createdBy MUST fail closed (never omit tenant filter)
    const store = createShareArtifactStore(d1)
    const owned = await store.create({
      kind: 'report',
      title: 'Tenant Owned',
      payload: { confidential: 'api_key_xyz' },
      createdBy: 'usr_tenant_a',
      ttlSec: 3600,
    })
    expect(await store.revoke({ id: owned.artifact.id, createdBy: '' })).toEqual({ revoked: false })
    expect(await store.revoke({ id: owned.artifact.id, createdBy: '   ' })).toEqual({
      revoked: false,
    })
    expect(await store.getByToken(owned.token)).not.toBeNull()

    // 5. Public 200 GET strips createdBy and reviewerEmail by default; opt-in exposeReviewerEmail keeps email
    await store.recordReview({
      token: owned.token,
      decision: 'changes_requested',
      reviewerName: 'Jane Reviewer',
      reviewerEmail: 'jane.private@client.example',
      comment: 'Needs polish',
    })

    const publicGet = await closedRoutes.handleGet(
      new Request(`https://app.example.com/api/share/${owned.token}`),
      owned.token,
    )
    expect(publicGet.status).toBe(200)
    const publicGetBody = (await publicGet.json()) as {
      ok: boolean
      artifact: Record<string, unknown> & { reviews: Array<Record<string, unknown>> }
    }
    expect('createdBy' in publicGetBody.artifact).toBe(false)
    expect('reviewerEmail' in publicGetBody.artifact.reviews[0]).toBe(false)

    const optInRoutes = createShareArtifactRoutes({ db: d1, exposeReviewerEmail: true })
    const optInGet = await optInRoutes.handleGet(
      new Request(`https://app.example.com/api/share/${owned.token}`),
      owned.token,
    )
    const optInBody = (await optInGet.json()) as {
      artifact: Record<string, unknown> & { reviews: Array<Record<string, unknown>> }
    }
    expect('createdBy' in optInBody.artifact).toBe(false)
    expect(optInBody.artifact.reviews[0]?.reviewerEmail).toBe('jane.private@client.example')

    // 6. 410 EXPIRED returns minimal metadata ONLY (no payload, no reviews, no createdBy)
    const expiredItem = await store.create({
      kind: 'audit',
      title: 'Expired Confidential Audit',
      payload: { secretTokens: ['sk_live_123'] },
      createdBy: 'usr_owner_secret',
      expiresAt: '2020-01-01T00:00:00.000Z',
    })
    const expiredRes = await closedRoutes.handleGet(
      new Request(`https://app.example.com/api/share/${expiredItem.token}`),
      expiredItem.token,
    )
    expect(expiredRes.status).toBe(410)
    const expiredBody = (await expiredRes.json()) as {
      ok: boolean
      error: string
      artifact: Record<string, unknown>
    }
    expect(expiredBody.ok).toBe(false)
    expect(expiredBody.error).toBe('expired')
    expect(expiredBody.artifact).toEqual({
      id: expiredItem.artifact.id,
      kind: 'audit',
      title: 'Expired Confidential Audit',
      status: 'expired',
      expiresAt: '2020-01-01T00:00:00.000Z',
    })
    expect('payload' in expiredBody.artifact).toBe(false)
    expect('reviews' in expiredBody.artifact).toBe(false)
    expect('createdBy' in expiredBody.artifact).toBe(false)
  })

  it('P1-5, P1-6, P1-7, P1-8 & P2-17: normalizes expiresAt UTC, enforces terminal approval & review cap & revoke TOCTOU safety, streams bounded JSON, MySQL DDL, and Hono param mount', async () => {
    const store = createShareArtifactStore(d1, { maxReviewsPerArtifact: 2 })

    // P1-5: Timezone offset normalization for exact lexical purgeExpired
    const tzItem = await store.create({
      kind: 'report',
      title: 'TZ Offset Item',
      payload: {},
      expiresAt: '2026-12-26T18:00:00+08:00', // == 2026-12-26T10:00:00.000Z
    })
    expect(tzItem.artifact.expiresAt).toBe('2026-12-26T10:00:00.000Z')
    const rawTz = sqliteDb
      .prepare('SELECT expires_at FROM share_artifacts WHERE id = ?')
      .get(tzItem.artifact.id) as { expires_at: string }
    expect(rawTz.expires_at).toBe('2026-12-26T10:00:00.000Z')
    expect(await store.purgeExpired({ now: '2026-12-26T09:59:59.000Z' })).toEqual({ deletedCount: 0 })
    expect(await store.purgeExpired({ now: '2026-12-26T10:00:00.000Z' })).toEqual({ deletedCount: 1 })

    // P1-6a: Terminal approved rejects further reviews (409 already_approved) unless allowReReview: true
    const approvalTarget = await store.create({
      kind: 'mockup',
      title: 'Final Signoff',
      payload: {},
      ttlSec: 3600,
    })
    await store.recordReview({
      token: approvalTarget.token,
      decision: 'approved',
      reviewerName: 'Alice',
    })
    await expect(
      store.recordReview({
        token: approvalTarget.token,
        decision: 'changes_requested',
        reviewerName: 'Bob',
      }),
    ).rejects.toMatchObject({ status: 409, details: { reason: 'already_approved' } })

    const reReviewStore = createShareArtifactStore(d1, { allowReReview: true })
    const reReviewed = await reReviewStore.recordReview({
      token: approvalTarget.token,
      decision: 'changes_requested',
      reviewerName: 'Bob',
    })
    expect(reReviewed.artifact.status).toBe('changes_requested')

    // P1-6b: maxReviewsPerArtifact cap (429)
    const capTarget = await store.create({
      kind: 'mockup',
      title: 'Capped Reviews',
      payload: {},
      ttlSec: 3600,
    })
    await store.recordReview({
      token: capTarget.token,
      decision: 'changes_requested',
      reviewerName: 'R1',
    })
    await store.recordReview({
      token: capTarget.token,
      decision: 'changes_requested',
      reviewerName: 'R2',
    })
    await expect(
      store.recordReview({
        token: capTarget.token,
        decision: 'approved',
        reviewerName: 'R3',
      }),
    ).rejects.toMatchObject({ status: 429, details: { reason: 'max_reviews_exceeded' } })

    // P1-6c: TOCTOU race between recordReview() and concurrent revoke()
    const raceTarget = await store.create({
      kind: 'mockup',
      title: 'Race Artifact',
      payload: {},
      ttlSec: 3600,
    })
    let injectedRevoke = false
    const racingD1: D1DatabaseLike = {
      prepare(query: string) {
        const stmt = d1.prepare(query)
        const wrapStmt = (s: D1PreparedStatementLike): D1PreparedStatementLike => ({
          bind(...values: unknown[]) {
            return wrapStmt(s.bind(...values))
          },
          all<T = Record<string, unknown>>() {
            return s.all<T>()
          },
          first<T = Record<string, unknown>>() {
            return s.first<T>()
          },
          async run() {
            // Simulate concurrent revoke firing right before recordReview's conditional UPDATE
            if (!injectedRevoke && query.includes('UPDATE share_artifacts') && query.includes('SET status = ?')) {
              injectedRevoke = true
              await store.revoke(raceTarget.artifact.id)
            }
            return s.run()
          },
        })
        return wrapStmt(stmt)
      },
    }
    const racingStore = createShareArtifactStore(racingD1)
    await expect(
      racingStore.recordReview({
        token: raceTarget.token,
        decision: 'approved',
        reviewerName: 'Racing Reviewer',
      }),
    ).rejects.toMatchObject({ status: 404 })

    const postRaceRow = sqliteDb
      .prepare('SELECT status, revoked_at FROM share_artifacts WHERE id = ?')
      .get(raceTarget.artifact.id) as { status: string; revoked_at: string | null }
    expect(postRaceRow.revoked_at).not.toBeNull()
    expect(postRaceRow.status).toBe('expired')
    const postRaceReviews = sqliteDb
      .prepare('SELECT COUNT(*) AS cnt FROM share_artifact_reviews WHERE artifact_id = ?')
      .get(raceTarget.artifact.id) as { cnt: number }
    expect(postRaceReviews.cnt).toBe(0)

    // P1-7: Bounded streaming readJsonBody (Content-Length check + streaming cancel)
    const tinyRoutes = createShareArtifactRoutes({
      db: d1,
      allowAnonymousCreate: true,
      maxBodyBytes: 64,
    })
    const cl413 = await tinyRoutes.handleCreate(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '999999' },
        body: '{}',
      }),
    )
    expect(cl413.status).toBe(413)

    let pulls = 0
    let cancelled = false
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array(40).fill(65))
      },
      cancel() {
        cancelled = true
      },
    })
    const stream413 = await tinyRoutes.handleCreate(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversizedStream,
        duplex: 'half',
      } as RequestInit),
    )
    expect(stream413.status).toBe(413)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThanOrEqual(3)

    // P1-8 & P2-17: MySQL DDL omits DEFAULT '{}' on TEXT payload_json + expires_at index exists
    const mysqlStmts = buildShareArtifactsSchemaStatements('mysql')
    expect(mysqlStmts[0]).toContain('payload_json TEXT NOT NULL,')
    expect(mysqlStmts[0]).not.toContain("DEFAULT '{}'")
    expect(mysqlStmts.some((s) => s.includes('idx_share_artifacts_expires_at'))).toBe(true)

    // P2-17: tokenBytes clamping (<= 96 bytes -> 128 chars) remains valid for getByToken
    expect(generateShareToken(200).length).toBe(128)
    const longTokenStore = createShareArtifactStore(d1, { tokenBytes: 200 })
    const longCreated = await longTokenStore.create({
      kind: 'report',
      title: 'Clamped Token',
      payload: {},
    })
    expect(longCreated.token.length).toBe(128)
    expect(await longTokenStore.getByToken(longCreated.token)).not.toBeNull()

    // P2-17: Hono mount() uses c.req.param('token') for sub-router prefixes like /v1/api/share/:token
    const subRoutes = createShareArtifactRoutes({ db: d1, allowAnonymousCreate: true })
    const getHandlers = new Map<string, (c: { req: { raw: Request; param?: (n: string) => string | undefined }; env?: unknown }) => Response | Promise<Response>>()
    subRoutes.mount({
      post() {},
      get(path, handler) {
        getHandlers.set(path, handler)
      },
    })
    const subRes = await getHandlers.get('/api/share/:token')!({
      req: {
        raw: new Request(`https://app.example.com/v1/api/share/${longCreated.token}`),
        param: (name: string) => (name === 'token' ? longCreated.token : undefined),
      },
    })
    expect(subRes.status).toBe(200)
  })
})
