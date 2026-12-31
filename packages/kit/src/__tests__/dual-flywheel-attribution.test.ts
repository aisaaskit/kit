import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { FirstPartyEventSchema, defineTracking, type FirstPartyEvent } from '@aisaaskit/core'
import {
  buildCrossDomainHref,
  createBrowserTracker,
  parseLocation,
} from '../browser.js'
import {
  ACQUISITION_TYPES,
  FIRST_CLASS_ATTRIBUTION_CHANNELS,
  createAnalyticsIngestHandler,
  normalizeAcquisitionType,
  resolveAcquisitionType,
  resolveAttributionChannel,
} from '../analytics.js'
import {
  handleCollectEvents,
  type TrackingConfig,
  type TrackingEnvBindings,
} from '../tracking.js'
import {
  buildReportsIndexPayload,
  createShareArtifactRoutes,
  renderShareArtifactHtml,
  SHARE_ARTIFACTS_MIGRATION_SQL,
} from '../share-artifact.js'
import * as kitIndex from '../index.js'

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  }
}

describe('@aisaaskit/kit/browser — dual-flywheel UTM, placement, ak_vid stripping & buildCrossDomainHref', () => {
  it('parses all attribution parameters with proper precedence via parseLocation', () => {
    const full = parseLocation(
      'https://tool.example.com/audit?utm_source=aisaaskit_hub&utm_medium=hub_card&utm_campaign=q1&utm_content=flagship_acme&utm_term=checkout+audit&ak_pl=hero_card&placement=fallback_pl&ak_vid=v_hub_1&gf_vid=v_legacy&ref_share_id=shr_primary&ref_share=shr_alt&share_id=shr_old',
    )
    expect(full).toEqual({
      path: '/audit',
      utmSource: 'aisaaskit_hub',
      utmMedium: 'hub_card',
      utmCampaign: 'q1',
      utmContent: 'flagship_acme',
      utmTerm: 'checkout audit',
      placement: 'hero_card',
      crossDomainVid: 'v_hub_1',
      refShareId: 'shr_primary',
      internalParam: false,
      qaParam: false,
    })

    // Fallbacks: placement, gf_vid, ref_share, share_id
    const fallbacks1 = parseLocation(
      'https://tool.example.com/?placement=reply_r_saas&gf_vid=v_gf_9&ref_share=shr_from_ref_share',
    )
    expect(fallbacks1.placement).toBe('reply_r_saas')
    expect(fallbacks1.crossDomainVid).toBe('v_gf_9')
    expect(fallbacks1.refShareId).toBe('shr_from_ref_share')

    const fallbacks2 = parseLocation('https://tool.example.com/?ref=share&share_id=shr_from_viral')
    expect(fallbacks2.refShareId).toBe('shr_from_viral')
  })

  it('persists first_touch_content_id, strips ak_vid/gf_vid via replaceState, and attaches dual-flywheel fields to tracked events', async () => {
    const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const replaceStateCalls: Array<{ state: unknown; title: string; url: string | URL | null | undefined }> = []
    let currentBrowserUrl =
      'https://tool.example.com/analyze?utm_source=aisaaskit_hub&utm_medium=hub_card&utm_campaign=launch&utm_content=content_first&utm_term=seo+check&ak_pl=hub_hero&ak_vid=v_hub_999&ref_share_id=shr_42#preview'

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        innerWidth: 1440,
        location: {
          get href() {
            return currentBrowserUrl
          },
        },
        history: {
          state: { page: 1 },
          replaceState(state: unknown, title: string, url?: string | URL | null) {
            replaceStateCalls.push({ state, title, url })
            if (typeof url === 'string') {
              currentBrowserUrl = new URL(url, 'https://tool.example.com').toString()
            }
          },
        },
      },
    })

    try {
      const storage = createMemoryStorage()
      const tracker1 = createBrowserTracker({
        endpoint: '/e',
        projectId: 'audit-tool',
        env: 'production',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        storage,
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })

      // ak_vid stripped on init without losing other params or hash
      expect(replaceStateCalls).toHaveLength(1)
      expect(replaceStateCalls[0]!.state).toEqual({ page: 1 })
      expect(replaceStateCalls[0]!.url).toBe(
        '/analyze?utm_source=aisaaskit_hub&utm_medium=hub_card&utm_campaign=launch&utm_content=content_first&utm_term=seo+check&ak_pl=hub_hero&ref_share_id=shr_42#preview',
      )
      expect(currentBrowserUrl).not.toContain('ak_vid')
      expect(tracker1.firstTouchContentId).toBe('content_first')
      expect(tracker1.crossDomainVid).toBe('v_hub_999')
      expect(storage.map.get('aisaas_first_touch_content_id')).toBe('content_first')

      // Even AFTER ak_vid is stripped from URL bar, tracked events still include cross_domain_vid!
      const ev1 = tracker1.track('own_input_preview_done', { source_kind: 'url' })
      expect(ev1).not.toBeNull()
      expect(FirstPartyEventSchema.parse(ev1)).toMatchObject({
        utm_source: 'aisaaskit_hub',
        first_touch_utm_source: 'aisaaskit_hub',
        utm_content: 'content_first',
        first_touch_content_id: 'content_first',
        placement: 'hub_hero',
        ref_share_id: 'shr_42',
        cross_domain_vid: 'v_hub_999',
        props: {
          utm_medium: 'hub_card',
          utm_campaign: 'launch',
          utm_term: 'seo check',
          source_kind: 'url',
        },
      })
      await tracker1.destroy()

      // Subsequent visit with a different utm_content preserves first_touch_content_id
      currentBrowserUrl = 'https://tool.example.com/?utm_source=reddit&utm_content=content_second&ak_pl=reply_r_saas'
      const tracker2 = createBrowserTracker({
        endpoint: '/e',
        projectId: 'audit-tool',
        env: 'production',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        storage,
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      expect(replaceStateCalls).toHaveLength(1) // no ak_vid/gf_vid -> no replaceState call
      expect(tracker2.firstTouchContentId).toBe('content_first')
      const ev2 = tracker2.pageView('/')
      expect(ev2?.utm_content).toBe('content_second')
      expect(ev2?.first_touch_content_id).toBe('content_first')
      expect(ev2?.placement).toBe('reply_r_saas')
      expect(ev2?.cross_domain_vid).toBeUndefined()
      await tracker2.destroy()

      // stripTrackingParams: false disables URL stripping while still capturing gf_vid
      const tracker3 = createBrowserTracker({
        endpoint: '/e',
        projectId: 'audit-tool',
        env: 'production',
        flushIntervalMs: 0,
        autoFlushOnUnload: false,
        stripTrackingParams: false,
        locationHref: 'https://tool.example.com/tool?gf_vid=v_keep_me',
        storage: createMemoryStorage(),
        fetchImpl: async () => new Response('{}', { status: 200 }),
      })
      expect(replaceStateCalls).toHaveLength(1)
      expect(tracker3.crossDomainVid).toBe('v_keep_me')
      expect(tracker3.pageView()?.cross_domain_vid).toBe('v_keep_me')
      await tracker3.destroy()
    } finally {
      if (origWindowDesc) {
        Object.defineProperty(globalThis, 'window', origWindowDesc)
      } else {
        delete (globalThis as Record<string, unknown>).window
      }
    }
  })

  it('builds clean cross-domain handoff URLs via buildCrossDomainHref and round-trips with parseLocation', () => {
    expect(kitIndex.buildCrossDomainHref).toBe(buildCrossDomainHref)
    expect(kitIndex.parseLocation).toBe(parseLocation)

    const decorated = buildCrossDomainHref('https://tool.example.com/audit?existing=1#top', {
      visitorId: 'v_hub_777',
      contentId: 'benchmark_acme',
      placement: 'hub_card',
      source: 'aisaaskit_hub',
      medium: 'hub_referral',
      campaign: 'dual_flywheel',
      refShareId: 'shr_888',
    })
    expect(decorated).toContain('https://tool.example.com/audit?')
    expect(decorated).toContain('existing=1')
    expect(decorated).toContain('ak_vid=v_hub_777')
    expect(decorated).toContain('utm_content=benchmark_acme')
    expect(decorated).toContain('ak_pl=hub_card')
    expect(decorated).toContain('utm_source=aisaaskit_hub')
    expect(decorated).toContain('utm_medium=hub_referral')
    expect(decorated).toContain('utm_campaign=dual_flywheel')
    expect(decorated).toContain('ref_share_id=shr_888')
    expect(decorated.endsWith('#top')).toBe(true)

    const parsed = parseLocation(decorated)
    expect(parsed).toMatchObject({
      path: '/audit',
      crossDomainVid: 'v_hub_777',
      utmContent: 'benchmark_acme',
      placement: 'hub_card',
      utmSource: 'aisaaskit_hub',
      utmMedium: 'hub_referral',
      utmCampaign: 'dual_flywheel',
      refShareId: 'shr_888',
    })

    // Relative URL preserved as relative and blank/null params omitted
    const relative = buildCrossDomainHref('/tools/scan?mode=fast#start', {
      visitorId: '  ',
      contentId: null,
      placement: 'footer_link',
      source: 'hub',
    })
    expect(relative).toBe('/tools/scan?mode=fast&ak_pl=footer_link&utm_source=hub#start')

    // Non-HTTP(S) URLs left untouched
    expect(buildCrossDomainHref('javascript:alert(1)', { visitorId: 'v1' })).toBe(
      'javascript:alert(1)',
    )
    expect(buildCrossDomainHref('mailto:hi@example.com', { visitorId: 'v1' })).toBe(
      'mailto:hi@example.com',
    )
  })
})

describe('@aisaaskit/kit/analytics — ACQUISITION_TYPES & resolveAcquisitionType', () => {
  it('keeps FIRST_CLASS_ATTRIBUTION_CHANNELS (11 values) untouched and exports 14 ACQUISITION_TYPES', () => {
    expect(FIRST_CLASS_ATTRIBUTION_CHANNELS).toHaveLength(11)
    expect(ACQUISITION_TYPES).toEqual([
      'seo',
      'geo',
      'directory',
      'social',
      'community_reply',
      'outreach',
      'user_share',
      'hub_referral',
      'mcp',
      'chrome_extension',
      'email',
      'paid',
      'direct',
      'other',
    ])
    expect(kitIndex.ACQUISITION_TYPES).toBe(ACQUISITION_TYPES)
    expect(kitIndex.resolveAcquisitionType).toBe(resolveAcquisitionType)
    expect(kitIndex.normalizeAcquisitionType).toBe(normalizeAcquisitionType)
  })

  it('resolves all 14 acquisition types accurately with proper signal precedence', () => {
    // hub_referral
    expect(resolveAcquisitionType({ utmSource: 'aisaaskit_hub' })).toBe('hub_referral')
    expect(resolveAcquisitionType({ utmSource: 'hub_referral' })).toBe('hub_referral')
    expect(resolveAcquisitionType({ placement: 'hub_tool_card' })).toBe('hub_referral')
    expect(resolveAcquisitionType({ referrer: 'https://aisaaskit.app/tools' })).toBe('hub_referral')

    // user_share
    expect(resolveAcquisitionType({ refShareId: 'shr_abc123' })).toBe('user_share')
    expect(
      resolveAcquisitionType({ utmSource: 'share_artifact', utmMedium: 'viral_footer' }),
    ).toBe('user_share')
    expect(resolveAcquisitionType({ props: { share_id: 'shr_from_props' } })).toBe('user_share')

    // community_reply (beats generic social!)
    expect(
      resolveAcquisitionType({ utmSource: 'reddit', placement: 'reply_r_shopify' }),
    ).toBe('community_reply')
    expect(
      resolveAcquisitionType({ utmSource: 'x', utmMedium: 'community_reply' }),
    ).toBe('community_reply')
    expect(resolveAcquisitionType({ utmContent: 'reply_hn_42' })).toBe('community_reply')

    // outreach (beats generic email/social!)
    expect(
      resolveAcquisitionType({ utmSource: 'email', utmMedium: 'outreach' }),
    ).toBe('outreach')
    expect(resolveAcquisitionType({ utmSource: 'outreach' })).toBe('outreach')
    expect(
      resolveAcquisitionType({ utmSource: 'linkedin', placement: 'dm_founder_01' }),
    ).toBe('outreach')

    // directory
    expect(resolveAcquisitionType({ utmSource: 'toolify' })).toBe('directory')
    expect(resolveAcquisitionType({ utmSource: 'theresanaiforthat' })).toBe('directory')
    expect(resolveAcquisitionType({ utmSource: 'taaft' })).toBe('directory')
    expect(resolveAcquisitionType({ utmSource: 'alternativeto' })).toBe('directory')
    expect(resolveAcquisitionType({ utmSource: 'producthunt' })).toBe('directory')
    expect(resolveAcquisitionType({ utmMedium: 'directory' })).toBe('directory')
    expect(resolveAcquisitionType({ referrer: 'https://www.toolify.ai/tool/demo' })).toBe(
      'directory',
    )
    // Verify resolveAttributionChannel remains backward compatible for producthunt
    expect(resolveAttributionChannel({ utmSource: 'producthunt' })).toBe('social')

    // geo (ai_referral -> geo)
    expect(resolveAcquisitionType({ utmSource: 'chatgpt' })).toBe('geo')
    expect(resolveAcquisitionType({ referrer: 'https://perplexity.ai/search?q=audit' })).toBe(
      'geo',
    )
    expect(resolveAcquisitionType({ channel: 'ai_referral' })).toBe('geo')

    // seo (organic_search -> seo)
    expect(resolveAcquisitionType({ utmSource: 'google' })).toBe('seo')
    expect(resolveAcquisitionType({ referrer: 'https://www.google.com/search?q=audit' })).toBe(
      'seo',
    )
    expect(resolveAcquisitionType({ channel: 'organic_search' })).toBe('seo')

    // social, mcp, chrome_extension, email, paid, direct, other
    expect(resolveAcquisitionType({ utmSource: 'reddit' })).toBe('social')
    expect(resolveAcquisitionType({ path: '/api/mcp' })).toBe('mcp')
    expect(
      resolveAcquisitionType({ origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' }),
    ).toBe('chrome_extension')
    expect(resolveAcquisitionType({ utmSource: 'newsletter' })).toBe('email')
    expect(resolveAcquisitionType({ utmSource: 'google', utmMedium: 'cpc' })).toBe('paid')
    expect(resolveAcquisitionType({})).toBe('direct')
    expect(resolveAcquisitionType({ utmSource: 'unknown_partner' })).toBe('other')
    expect(resolveAcquisitionType({ referrer: 'https://someblog.example.org/post' })).toBe('other')

    // Explicit canonical override
    expect(
      resolveAcquisitionType({ acquisitionType: 'OUTREACH', utmSource: 'google' }),
    ).toBe('outreach')
  })

  it('auto-resolves acquisition_type in createAnalyticsIngestHandler while forwarding all dual-flywheel fields', async () => {
    const tracking = defineTracking({
      events: {
        sample_viewed: {
          source: 'client',
          passive: false,
          properties: z.object({ sample_id: z.string() }).strict(),
          destinations: ['first_party'],
        },
      },
    })
    const { serverWhitelist } = tracking.compileArtifacts()
    const accepted: FirstPartyEvent[] = []
    const ingest = createAnalyticsIngestHandler({
      whitelist: serverWhitelist,
      env: 'production',
      onAccept: (evts) => void accepted.push(...evts),
    })

    const res = await ingest(
      new Request('https://tool.example.com/e', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event_id: 'ing_df_1',
          project_id: 'demo-tool',
          env: 'production',
          event_name: 'sample_viewed',
          occurred_at: '2026-12-30T12:00:00.000Z',
          actor_key: 'anon:v_1',
          visitor_id: 'v_1',
          path: '/samples/acme',
          utm_source: 'reddit',
          utm_content: 'thread_99',
          placement: 'reply_r_shopify',
          first_touch_content_id: 'thread_99',
          cross_domain_vid: 'v_hub_1',
          props: { sample_id: 'acme', utm_term: 'checkout' },
        }),
      }),
    )
    expect(res.status).toBe(200)
    expect(accepted).toHaveLength(1)
    expect(accepted[0]).toMatchObject({
      utm_content: 'thread_99',
      placement: 'reply_r_shopify',
      acquisition_type: 'community_reply',
      first_touch_content_id: 'thread_99',
      cross_domain_vid: 'v_hub_1',
      props: { sample_id: 'acme', utm_term: 'checkout' },
    })
  })
})

describe('@aisaaskit/kit/tracking — handleCollectEvents dual-flywheel forwarding', () => {
  const config: TrackingConfig = {
    projectId: 'demo-tool',
    events: {
      page_view: { source: 'client', properties: z.object({}).passthrough() },
      own_input_preview_done: {
        source: 'both',
        properties: z.object({ mode: z.string() }).strict(),
      },
    },
  }

  it('forwards utm_content, placement, auto-resolved acquisition_type, first_touch_content_id, ref_share_id, cross_domain_vid to D1 & Dashboard', async () => {
    const dbRows: unknown[][] = []
    const forwarded: FirstPartyEvent[] = []
    const pending: Promise<unknown>[] = []
    const env: TrackingEnvBindings = {
      ENVIRONMENT: 'production',
      AISAAS_PROJECT_ID: 'demo-tool',
      AISAAS_DASHBOARD_TOKEN: 'tok_df',
      DB: {
        prepare() {
          const stmt = {
            values: [] as unknown[],
            bind(...values: unknown[]) {
              stmt.values = values
              return stmt
            },
            async run() {
              dbRows.push(stmt.values)
            },
          }
          return stmt
        },
        async batch(stmts) {
          for (const s of stmts) await s.run()
        },
      },
      DASHBOARD: {
        async fetch(_input, init) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { events: FirstPartyEvent[] }
          forwarded.push(...body.events)
          return Response.json({ accepted: body.events.length })
        },
      },
    }

    // End-to-end: buildCrossDomainHref -> createBrowserTracker -> handleCollectEvents
    const handoffUrl = buildCrossDomainHref('https://tool.example.com/run', {
      visitorId: 'v_hub_origin_42',
      contentId: 'hub_guide_checkout',
      placement: 'hub_inline_cta',
      source: 'aisaaskit_hub',
      medium: 'hub_referral',
      campaign: 'q1_launch',
      refShareId: 'shr_peer_7',
    })
    const tracker = createBrowserTracker({
      endpoint: '/e',
      projectId: 'demo-tool',
      env: 'production',
      flushIntervalMs: 0,
      autoFlushOnUnload: false,
      locationHref: handoffUrl,
      storage: createMemoryStorage(),
      fetchImpl: async () => new Response('{}', { status: 200 }),
    })
    const clientEvt = tracker.track('own_input_preview_done', { mode: 'url' })!
    await tracker.destroy()

    const res = await handleCollectEvents(
      new Request('https://tool.example.com/e', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          events: [
            clientEvt,
            {
              event_id: 'explicit_acq_1',
              event_name: 'page_view',
              visitor_id: 'v_2',
              path: '/pricing',
              utm_source: 'google',
              acquisition_type: 'outreach',
              utm_content: 'cold_v2',
              placement: 'outreach_email_1',
            },
          ],
        }),
      }),
      env,
      config,
      { waitUntil: (p) => void pending.push(p) },
    )
    expect(res.status).toBe(200)
    await Promise.all(pending)
    expect(forwarded).toHaveLength(2)

    // 1st event: ref_share_id wins -> user_share, all 6 fields forwarded & schema-valid
    expect(FirstPartyEventSchema.parse(forwarded[0])).toMatchObject({
      utm_source: 'aisaaskit_hub',
      utm_content: 'hub_guide_checkout',
      placement: 'hub_inline_cta',
      acquisition_type: 'user_share',
      first_touch_content_id: 'hub_guide_checkout',
      ref_share_id: 'shr_peer_7',
      cross_domain_vid: 'v_hub_origin_42',
    })

    // 2nd event: explicit acquisition_type preserved
    expect(FirstPartyEventSchema.parse(forwarded[1])).toMatchObject({
      acquisition_type: 'outreach',
      utm_content: 'cold_v2',
      placement: 'outreach_email_1',
    })

    // D1 row persists all dual-flywheel fields inside props_json without breaking 9-col schema
    expect(dbRows).toHaveLength(2)
    const d1Props0 = JSON.parse(String(dbRows[0]![7])) as Record<string, unknown>
    expect(d1Props0).toMatchObject({
      mode: 'url',
      utm_content: 'hub_guide_checkout',
      placement: 'hub_inline_cta',
      acquisition_type: 'user_share',
      first_touch_content_id: 'hub_guide_checkout',
      ref_share_id: 'shr_peer_7',
      cross_domain_vid: 'v_hub_origin_42',
    })
  })
})

describe('@aisaaskit/kit/share-artifact — dual-exit hubUrl footer & buildReportsIndexPayload', () => {
  const sampleArtifact = {
    id: 'shr_hub_001',
    kind: 'seo_audit',
    title: 'Checkout Readiness Audit',
    payload: {
      score: 92,
      verdict: 'Strong',
      summary: 'All critical checkout guardrails passed.',
    },
    whiteLabel: false,
    status: 'pending_approval' as const,
    createdAt: '2026-12-30T00:00:00.000Z',
  }

  it('renders subtle Hub footer link when hubUrl is set, preserves on-domain primary CTA, guards white-label & XSS', () => {
    const html = renderShareArtifactHtml(sampleArtifact, {
      token: 'tok_dual_exit_123456789012',
      baseOrigin: 'https://auditkit.example.com',
      siteName: 'AuditKit',
      ctaLabel: 'Run your own audit',
      ctaUrl: 'https://auditkit.example.com/',
      hubUrl: 'https://aisaaskit.app/tools?utm_source=auditkit',
    })

    // Primary CTA stays on-domain with ref=share & share_id for 2b trial K-factor
    expect(html).toContain('https://auditkit.example.com/?ref=share&amp;share_id=shr_hub_001')
    expect(html).toContain('Run your own audit')
    // Subtle secondary Hub link rendered with default label
    expect(html).toContain('href="https://aisaaskit.app/tools?utm_source=auditkit"')
    expect(html).toContain('Built with AISaaSKit · Explore more tools')
    expect(html).toContain('rel="noopener noreferrer"')

    // Custom hubCtaLabel (HTML-escaped)
    const customHtml = renderShareArtifactHtml(sampleArtifact, {
      token: 'tok_dual_exit_123456789012',
      siteName: 'AuditKit',
      hubUrl: 'https://hub.example.com',
      hubCtaLabel: 'Explore <More> Tools',
    })
    expect(customHtml).toContain('href="https://hub.example.com/"')
    expect(customHtml).toContain('Explore &lt;More&gt; Tools')
    expect(customHtml).not.toContain('Explore <More>')

    // White-label hides BOTH primary footer and Hub link
    const whiteLabelHtml = renderShareArtifactHtml(
      { ...sampleArtifact, whiteLabel: true },
      {
        token: 'tok_dual_exit_123456789012',
        siteName: 'AuditKit',
        hubUrl: 'https://aisaaskit.app',
      },
    )
    expect(whiteLabelHtml).not.toContain('aisaaskit.app')
    expect(whiteLabelHtml).not.toContain('Built with AISaaSKit')
    expect(whiteLabelHtml).not.toContain('Powered by AuditKit')

    // Unsafe javascript: hubUrl is blocked
    const xssHtml = renderShareArtifactHtml(sampleArtifact, {
      token: 'tok_dual_exit_123456789012',
      siteName: 'AuditKit',
      hubUrl: 'javascript:alert(1)',
    })
    expect(xssHtml).not.toContain('javascript:')
    expect(xssHtml).not.toContain('Built with AISaaSKit')

    // Omitting hubUrl does not render Hub link
    const noHubHtml = renderShareArtifactHtml(sampleArtifact, {
      token: 'tok_dual_exit_123456789012',
      siteName: 'AuditKit',
    })
    expect(noHubHtml).not.toContain('Built with AISaaSKit')
    expect(noHubHtml).toContain('Powered by AuditKit')
  })

  it('wires publicBranding.hubUrl through createShareArtifactRoutes GET /s/:token', async () => {
    const mod = (await import('node:sqlite')) as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void
        prepare(sql: string): {
          run(...params: unknown[]): { changes: number | bigint }
          get(...params: unknown[]): Record<string, unknown> | undefined
          all(...params: unknown[]): Record<string, unknown>[]
        }
        close(): void
      }
    }
    const sqlite = new mod.DatabaseSync(':memory:')
    sqlite.exec(SHARE_ARTIFACTS_MIGRATION_SQL)
    const makeStmt = (query: string, bound: unknown[] = []) => ({
      bind: (...values: unknown[]) => makeStmt(query, values),
      all: async <T = Record<string, unknown>>() => ({
        results: sqlite.prepare(query).all(...bound) as T[],
      }),
      first: async <T = Record<string, unknown>>() =>
        (sqlite.prepare(query).get(...bound) as T | undefined) ?? null,
      run: async () => {
        const r = sqlite.prepare(query).run(...bound)
        return { success: true, meta: { changes: Number(r.changes) } }
      },
    })
    const d1 = {
      prepare: (query: string) => makeStmt(query),
      exec: async (query: string) => sqlite.exec(query),
    }

    try {
      const routes = createShareArtifactRoutes({
        db: d1,
        allowAnonymousCreate: true,
        publicBasePath: '/s',
        publicBranding: {
          siteName: 'CheckKit',
          hubUrl: 'https://aisaaskit.app/hub',
          hubCtaLabel: 'More free tools on AISaaSKit',
        },
      })
      const created = await routes.handleRequest(
        new Request('https://checkkit.example.com/api/share', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'audit', title: 'Flagship Report', payload: { score: 85 } }),
        }),
      )
      const { token } = (await created!.json()) as { token: string }
      const view = await routes.handleRequest(
        new Request(`https://checkkit.example.com/s/${token}`),
      )
      expect(view?.status).toBe(200)
      const html = await view!.text()
      expect(html).toContain('https://aisaaskit.app/hub')
      expect(html).toContain('More free tools on AISaaSKit')
    } finally {
      sqlite.close()
    }
  })

  it('builds a clean /reports/index.json payload via buildReportsIndexPayload with URL normalization, dedup, sanitization & limit', () => {
    expect(kitIndex.buildReportsIndexPayload).toBe(buildReportsIndexPayload)

    const payload = buildReportsIndexPayload(
      [
        {
          id: 'rpt_acme',
          slug: 'acme-checkout',
          title: 'Acme Checkout Readiness',
          url: '/s/tok_acme_1',
          kind: 'checkout_audit',
          summary: '2 high-impact conversion fixes found.',
          targetDomain: 'acme.example.com',
          score: 84,
          verdict: 'Good',
          ogImageUrl: '/s/tok_acme_1/og.svg',
          publishedAt: '2026-12-29T10:00:00Z',
          tags: ['shopify', ' checkout ', 'shopify', ''],
        },
        {
          // duplicate id -> skipped
          id: 'rpt_acme',
          title: 'Duplicate Should Be Dropped',
          url: '/s/tok_dup',
        },
        {
          // unsafe protocol -> skipped
          id: 'rpt_xss',
          title: 'Bad Report',
          url: 'javascript:alert(1)',
        },
        {
          id: 'rpt_beta',
          title: 'Beta Pricing Teardown',
          url: 'https://auditkit.example.com/s/tok_beta_2',
          target_domain: 'beta.example.com',
          score: Number.NaN,
          verdict: null,
          updated_at: 'not-a-date',
        },
        {
          id: 'rpt_third',
          title: 'Third Report (trimmed by limit)',
          url: '/s/tok_third_3',
        },
      ],
      {
        projectId: 'audit-kit',
        siteName: 'AuditKit',
        baseOrigin: 'https://auditkit.example.com/',
        generatedAt: '2026-12-30T12:00:00.000Z',
        limit: 2,
      },
    )

    expect(payload).toEqual({
      schema_version: 1,
      generated_at: '2026-12-30T12:00:00.000Z',
      site: {
        project_id: 'audit-kit',
        name: 'AuditKit',
        origin: 'https://auditkit.example.com',
      },
      count: 2,
      reports: [
        {
          id: 'rpt_acme',
          slug: 'acme-checkout',
          title: 'Acme Checkout Readiness',
          url: 'https://auditkit.example.com/s/tok_acme_1',
          kind: 'checkout_audit',
          summary: '2 high-impact conversion fixes found.',
          target_domain: 'acme.example.com',
          score: 84,
          verdict: 'Good',
          og_image_url: 'https://auditkit.example.com/s/tok_acme_1/og.svg',
          published_at: '2026-12-29T10:00:00.000Z',
          tags: ['shopify', 'checkout'],
        },
        {
          id: 'rpt_beta',
          title: 'Beta Pricing Teardown',
          url: 'https://auditkit.example.com/s/tok_beta_2',
          target_domain: 'beta.example.com',
          verdict: null,
          tags: [],
        },
      ],
    })
  })
})
