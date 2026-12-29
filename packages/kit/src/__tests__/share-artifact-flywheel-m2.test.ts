import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { D1DatabaseLike, D1PreparedStatementLike } from '../adapters.js'
import {
  DEFAULT_SHARE_REDACT_KEYS,
  SHARE_ARTIFACTS_MIGRATION_SQL,
  SHARE_VIRAL_EVENT_NAMES,
  buildPeerFirstValueEvent,
  createShareArtifactRoutes,
  createShareArtifactStore,
  extractShareArtifactSummary,
  extractShareAttributionFromUrl,
  redactSharePayload,
  renderShareArtifactHtml,
  renderShareArtifactOgSvg,
  type ShareViralTelemetryEvent,
} from '../share-artifact.js'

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

describe('@aisaaskit/kit/share-artifact M2 PLG Flywheel upgrade', () => {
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

  it('redacts sensitive keys recursively via redactSharePayload and store.create({ redact: true })', async () => {
    expect(DEFAULT_SHARE_REDACT_KEYS).toContain('email')
    expect(DEFAULT_SHARE_REDACT_KEYS).toContain('apiKey')
    expect(DEFAULT_SHARE_REDACT_KEYS).toContain('authorization')
    expect(DEFAULT_SHARE_REDACT_KEYS).toContain('privateKey')

    const original = {
      score: 84,
      targetUrl: 'https://shop.example.com',
      owner: {
        email: 'founder@shop.example.com',
        phone: '+1-555-0199',
        apiKey: 'sk_live_secret',
        nested: [{ accessToken: 'tok_abc', ok: true }],
      },
      headers: {
        Authorization: 'Bearer xyz',
        Cookie: 'session=secret',
      },
      note: 'Public note',
    }

    const redacted = redactSharePayload(original, {
      customRedactor: (key, value) => (key === 'note' && typeof value === 'string' ? `${value} (checked)` : value),
    })

    // Original must not be mutated
    expect(original.owner.email).toBe('founder@shop.example.com')
    expect(redacted.score).toBe(84)
    expect(redacted.owner.email).toBe('[REDACTED]')
    expect(redacted.owner.phone).toBe('[REDACTED]')
    expect(redacted.owner.apiKey).toBe('[REDACTED]')
    expect(redacted.owner.nested[0].accessToken).toBe('[REDACTED]')
    expect(redacted.owner.nested[0].ok).toBe(true)
    expect(redacted.headers.Authorization).toBe('[REDACTED]')
    expect(redacted.headers.Cookie).toBe('[REDACTED]')
    expect(redacted.note).toBe('Public note (checked)')

    // Store persists redacted payload when redact: true, keeps raw when redact omitted
    const store = createShareArtifactStore(d1)
    const savedRedacted = await store.create({
      kind: 'audit',
      title: 'Redacted Audit',
      payload: original,
      redact: true,
    })
    expect((savedRedacted.artifact.payload.owner as Record<string, unknown>).email).toBe('[REDACTED]')

    const savedRaw = await store.create({
      kind: 'audit',
      title: 'Raw Audit',
      payload: original,
    })
    expect((savedRaw.artifact.payload.owner as Record<string, unknown>).email).toBe('founder@shop.example.com')
  })

  it('extracts structured summary, renders 1200x630 OG SVG, and renders public HTML snapshot with viral footer & white-label guard', () => {
    const artifact = {
      id: 'shr_demo_001',
      kind: 'seo_audit',
      title: 'Storefront Readiness <Report>',
      payload: {
        score: 88,
        verdict: 'Ready to Ship',
        summary: 'Strong technical baseline with 2 minor metadata improvements.',
        targetUrl: 'https://acme.example.com',
        metrics: [
          { label: 'Checks Passed', value: '18/20' },
          { label: 'Critical Issues', value: '0' },
          { label: 'Load Score', value: '94' },
        ],
        recommendations: ['Add FAQ JSON-LD <script>', 'Compress hero WebP'],
      },
      whiteLabel: false,
      status: 'pending_approval' as const,
      expiresAt: null,
      createdBy: 'usr_creator_1',
      viewCount: 3,
      revokedAt: null,
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
    }

    const summary = extractShareArtifactSummary(artifact)
    expect(summary.headline).toBe('Storefront Readiness <Report>')
    expect(summary.score).toBe(88)
    expect(summary.verdict).toBe('Ready to Ship')
    expect(summary.targetUrl).toBe('https://acme.example.com')
    expect(summary.metrics).toHaveLength(3)
    expect(summary.highlights).toEqual(['Add FAQ JSON-LD <script>', 'Compress hero WebP'])

    // OG SVG
    const svg = renderShareArtifactOgSvg(artifact, {
      siteName: 'AuditKit',
      hubName: 'GrowthHub',
    })
    expect(svg).toContain('<svg')
    expect(svg).toContain('viewBox="0 0 1200 630"')
    expect(svg).toContain('width="1200"')
    expect(svg).toContain('height="630"')
    expect(svg).toContain('Storefront Readiness &lt;Report&gt;')
    expect(svg).not.toContain('<Report>')
    expect(svg).toContain('88')
    expect(svg).toContain('Powered by AuditKit')

    // White-label hides branding in SVG and HTML
    const wlSvg = renderShareArtifactOgSvg({ ...artifact, whiteLabel: true }, { siteName: 'AuditKit' })
    expect(wlSvg).not.toContain('Powered by AuditKit')

    // Public HTML snapshot
    const html = renderShareArtifactHtml(artifact, {
      token: 'tok_abc123456789012345678',
      publicBasePath: '/s',
      baseOrigin: 'https://auditkit.example.com',
      siteName: 'AuditKit',
      ctaLabel: '免费测测你的网址',
      ctaUrl: 'https://auditkit.example.com/',
    })
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />')
    expect(html).toContain('<meta name="referrer" content="no-referrer" />')
    expect(html).toContain('property="og:image" content="https://auditkit.example.com/s/tok_abc123456789012345678/og.svg"')
    expect(html).toContain('name="twitter:image" content="https://auditkit.example.com/s/tok_abc123456789012345678/og.svg"')
    expect(html).toContain('Add FAQ JSON-LD &lt;script&gt;')
    expect(html).toContain('Powered by AuditKit')
    expect(html).toContain('免费测测你的网址')
    expect(html).toContain('ref=share')
    expect(html).toContain('share_id=shr_demo_001')
    expect(html).toContain('utm_source=share_artifact')
    expect(html).toContain('utm_medium=viral_footer')

    const wlHtml = renderShareArtifactHtml(
      { ...artifact, whiteLabel: true },
      {
        token: 'tok_abc123456789012345678',
        publicBasePath: '/s',
        baseOrigin: 'https://auditkit.example.com',
        siteName: 'AuditKit',
      },
    )
    expect(wlHtml).not.toContain('Powered by AuditKit')
    expect(wlHtml).not.toContain('utm_medium=viral_footer')
  })

  it('dispatches public /s/:token, /s/:token/og.svg, DELETE/POST revoke (fail-closed), Referrer-Policy, and viral telemetry chain', async () => {
    expect(SHARE_VIRAL_EVENT_NAMES).toEqual(['share_created', 'share_opened', 'peer_first_value'])

    const events: ShareViralTelemetryEvent[] = []

    // 1. Fail-closed revoke when authorizeRevoke is omitted
    const noRevokeRoutes = createShareArtifactRoutes({
      db: d1,
      allowAnonymousCreate: true,
    })
    const created1 = await noRevokeRoutes.handleCreate(
      new Request('https://app.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'audit', title: 'Test', payload: { score: 75 } }),
      }),
    )
    expect(created1.headers.get('referrer-policy')).toBe('no-referrer')
    const created1Body = (await created1.json()) as { token: string }
    const blockedRevoke = await noRevokeRoutes.handleRequest(
      new Request(`https://app.example.com/api/share/${created1Body.token}`, { method: 'DELETE' }),
    )
    expect(blockedRevoke?.status).toBe(403)
    expect(blockedRevoke?.headers.get('referrer-policy')).toBe('no-referrer')
    expect(await blockedRevoke?.json()).toMatchObject({
      ok: false,
      error: 'revoke_authorization_required',
    })

    // 2. Full PLG flywheel routes with redaction, publicBasePath, authorizeRevoke, and onViralEvent
    const routes = createShareArtifactRoutes({
      db: d1,
      redact: true,
      publicBasePath: '/s',
      publicBranding: {
        siteName: 'CheckHub',
        ctaLabel: 'Run Free Check',
        ctaUrl: 'https://checkhub.example.com/',
      },
      authorizeCreate: () => ({ allowed: true, createdBy: 'usr_owner' }),
      authorizeRevoke: (req) => {
        if (req.headers.get('authorization') === 'Bearer owner_key') {
          return { allowed: true, createdBy: 'usr_owner' }
        }
        return { allowed: false, status: 403, message: 'Forbidden' }
      },
      onViralEvent: (ev) => {
        events.push(ev)
      },
    })

    const createRes = await routes.handleRequest(
      new Request('https://checkhub.example.com/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'audit',
          title: 'Checkout Audit',
          payload: { score: 91, email: 'private@user.example', summary: 'All green' },
        }),
      }),
    )
    expect(createRes?.status).toBe(201)
    const { token, artifact } = (await createRes!.json()) as {
      token: string
      artifact: { id: string; payload: { email: string } }
    }
    expect(artifact.payload.email).toBe('[REDACTED]')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      eventName: 'share_created',
      artifactId: artifact.id,
      kind: 'audit',
      whiteLabel: false,
    })

    // Creator opens share -> isPeer === false
    const creatorOpen = await routes.handleRequest(
      new Request(`https://checkhub.example.com/s/${token}`, {
        headers: { 'x-visitor-id': 'usr_owner' },
      }),
    )
    expect(creatorOpen?.status).toBe(200)
    expect(creatorOpen?.headers.get('content-type')).toContain('text/html')
    expect(creatorOpen?.headers.get('referrer-policy')).toBe('no-referrer')
    expect(creatorOpen?.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(creatorOpen?.headers.get('cache-control')).toBe('no-store')
    expect(events[1]).toMatchObject({
      eventName: 'share_opened',
      artifactId: artifact.id,
      isPeer: false,
      viewCount: 1,
      viewerId: 'usr_owner',
    })

    // Peer opens share -> isPeer === true
    const peerOpen = await routes.handleRequest(
      new Request(`https://checkhub.example.com/s/${token}`, {
        headers: { 'x-visitor-id': 'vis_peer_99' },
      }),
    )
    expect(peerOpen?.status).toBe(200)
    const peerHtml = await peerOpen!.text()
    expect(peerHtml).toContain('Powered by CheckHub')
    expect(peerHtml).toContain(`share_id=${artifact.id}`)
    expect(events[2]).toMatchObject({
      eventName: 'share_opened',
      artifactId: artifact.id,
      isPeer: true,
      viewCount: 2,
      viewerId: 'vis_peer_99',
    })

    // OG SVG endpoint does not inflate viewCount and sets security headers
    const ogRes = await routes.handleRequest(
      new Request(`https://checkhub.example.com/s/${token}/og.svg`),
    )
    expect(ogRes?.status).toBe(200)
    expect(ogRes?.headers.get('content-type')).toContain('image/svg+xml')
    expect(ogRes?.headers.get('referrer-policy')).toBe('no-referrer')
    expect(ogRes?.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    const ogSvg = await ogRes!.text()
    expect(ogSvg).toContain('viewBox="0 0 1200 630"')
    expect(ogSvg).toContain('Checkout Audit')

    // Peer clicks viral footer CTA and completes first value
    const attribution = extractShareAttributionFromUrl(
      `https://checkhub.example.com/?ref=share&share_id=${artifact.id}&utm_source=share_artifact&utm_medium=viral_footer`,
    )
    expect(attribution).toEqual({
      ref: 'share',
      shareId: artifact.id,
      utmSource: 'share_artifact',
      utmMedium: 'viral_footer',
    })
    const peerEvent = buildPeerFirstValueEvent(attribution!, { toolId: 'checkout_audit' })
    expect(peerEvent).toMatchObject({
      eventName: 'peer_first_value',
      shareId: artifact.id,
      isPeer: true,
      ref: 'share',
      toolId: 'checkout_audit',
    })

    // Unauthorized revoke -> 403
    const badRevoke = await routes.handleRequest(
      new Request(`https://checkhub.example.com/api/share/${token}/revoke`, { method: 'POST' }),
    )
    expect(badRevoke?.status).toBe(403)

    // Authorized revoke via POST /:token/revoke -> 200, subsequent /s/:token -> 404
    const goodRevoke = await routes.handleRequest(
      new Request(`https://checkhub.example.com/api/share/${token}/revoke`, {
        method: 'POST',
        headers: { authorization: 'Bearer owner_key' },
      }),
    )
    expect(goodRevoke?.status).toBe(200)
    expect(await goodRevoke?.json()).toEqual({ ok: true, revoked: true })

    const afterRevoke = await routes.handleRequest(
      new Request(`https://checkhub.example.com/s/${token}`),
    )
    expect(afterRevoke?.status).toBe(404)
  })
})
