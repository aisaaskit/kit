import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  FirstPartyEventSchema,
  NON_RETURN_EMAIL_EVENTS,
  OWN_INPUT_PREVIEW_EVENTS,
  SAMPLE_VIEW_EVENTS,
  SYSTEM_ENVELOPE_PROP_KEYS,
  defineTracking,
} from '../index.js'

describe('@aisaaskit/core: dual-flywheel attribution & telemetry schemas', () => {
  const baseEvent = {
    event_id: 'evt_df_1',
    project_id: 'demo-tool',
    env: 'production' as const,
    event_name: 'own_input_preview_done',
    occurred_at: '2026-12-30T12:00:00.000Z',
    actor_key: 'anon:v_123',
    visitor_id: 'v_123',
    path: '/tool',
  }

  it('keeps FirstPartyEventSchema backward compatible and validates all 6 optional dual-flywheel fields', () => {
    const minimal = FirstPartyEventSchema.parse(baseEvent)
    expect(minimal.utm_content).toBeUndefined()
    expect(minimal.placement).toBeUndefined()
    expect(minimal.acquisition_type).toBeUndefined()
    expect(minimal.first_touch_content_id).toBeUndefined()
    expect(minimal.ref_share_id).toBeUndefined()
    expect(minimal.cross_domain_vid).toBeUndefined()

    const enriched = FirstPartyEventSchema.parse({
      ...baseEvent,
      utm_source: 'aisaaskit_hub',
      first_touch_utm_source: 'aisaaskit_hub',
      utm_content: 'report_shopify_checkout_01',
      placement: 'hub_tool_card',
      acquisition_type: 'hub_referral',
      first_touch_content_id: 'report_shopify_checkout_01',
      ref_share_id: 'shr_abc123',
      cross_domain_vid: 'v_hub_origin_999',
    })
    expect(enriched).toMatchObject({
      utm_content: 'report_shopify_checkout_01',
      placement: 'hub_tool_card',
      acquisition_type: 'hub_referral',
      first_touch_content_id: 'report_shopify_checkout_01',
      ref_share_id: 'shr_abc123',
      cross_domain_vid: 'v_hub_origin_999',
    })

    for (const field of [
      'utm_content',
      'placement',
      'acquisition_type',
      'first_touch_content_id',
      'ref_share_id',
      'cross_domain_vid',
    ] as const) {
      expect(FirstPartyEventSchema.safeParse({ ...baseEvent, [field]: 12345 }).success).toBe(false)
    }
  })

  it('exports disjoint dual-flywheel event helper constants for 2a sample vs 2b own-input vs non-return emails', () => {
    expect(SAMPLE_VIEW_EVENTS).toContain('sample_viewed')
    expect(OWN_INPUT_PREVIEW_EVENTS).toContain('own_input_preview_done')
    expect(OWN_INPUT_PREVIEW_EVENTS).toContain('tool_generated')
    expect(OWN_INPUT_PREVIEW_EVENTS).toContain('first_value')
    expect(OWN_INPUT_PREVIEW_EVENTS).toContain('peer_first_value')
    expect(NON_RETURN_EMAIL_EVENTS).toContain('email_sent')
    expect(NON_RETURN_EMAIL_EVENTS).toContain('email_delivered')
    expect(NON_RETURN_EMAIL_EVENTS).toContain('email_opened')
    expect(NON_RETURN_EMAIL_EVENTS).toContain('email_bounced')
    expect(NON_RETURN_EMAIL_EVENTS).toContain('email_unsubscribed')
    expect(NON_RETURN_EMAIL_EVENTS).toContain('email_subscribed')

    const sampleSet = new Set<string>(SAMPLE_VIEW_EVENTS)
    const ownSet = new Set<string>(OWN_INPUT_PREVIEW_EVENTS)
    const emailSet = new Set<string>(NON_RETURN_EMAIL_EVENTS)

    for (const ev of sampleSet) {
      expect(ownSet.has(ev)).toBe(false)
      expect(emailSet.has(ev)).toBe(false)
    }
    for (const ev of ownSet) {
      expect(emailSet.has(ev)).toBe(false)
    }
  })

  it('preserves dual-flywheel envelope keys in SYSTEM_ENVELOPE_PROP_KEYS on .strict() defineTracking schemas', () => {
    for (const key of [
      'utm_content',
      'utm_term',
      'placement',
      'acquisition_type',
      'first_touch_content_id',
      'ref_share_id',
      'cross_domain_vid',
    ] as const) {
      expect(SYSTEM_ENVELOPE_PROP_KEYS).toContain(key)
    }

    const tracking = defineTracking({
      events: {
        own_input_preview_done: {
          source: 'client',
          passive: false,
          properties: z.object({ mode: z.enum(['url', 'upload']) }).strict(),
          destinations: ['first_party'],
        },
      },
    })

    const res = tracking.validateEvent(
      'own_input_preview_done',
      {
        mode: 'url',
        utm_content: 'post_01',
        utm_term: 'shopify checkout audit',
        placement: 'reply_r_shopify',
        acquisition_type: 'community_reply',
        first_touch_content_id: 'post_01',
        ref_share_id: 'shr_99',
        cross_domain_vid: 'v_hub_1',
      },
      'client',
    )
    expect(res.ok).toBe(true)
    expect(res.data).toMatchObject({
      mode: 'url',
      utm_content: 'post_01',
      utm_term: 'shopify checkout audit',
      placement: 'reply_r_shopify',
      acquisition_type: 'community_reply',
      first_touch_content_id: 'post_01',
      ref_share_id: 'shr_99',
      cross_domain_vid: 'v_hub_1',
    })
  })
})
