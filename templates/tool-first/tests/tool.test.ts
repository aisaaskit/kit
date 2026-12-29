import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { analyzeTool } from '../server/actions/analyzeTool.js'
import { app, enrichHtmlForRoute, isKnownAppRoute } from '../server/index.js'
import { runAnalysis } from '../server/services/analyzer.js'
import { PRERENDER_ROUTES, render } from '../web/src/entry-server.js'
import { getBillingPlanCtaState, isPlanActive, isPlanCheckoutBlocked } from '../web/src/lib/billing-plan-state.js'
import { cn } from '../web/src/lib/cn.js'
import { formatOrderAmount } from '../web/src/pages/AccountPage.js'
import { formatPlanPrice } from '../shared/pricing.js'
import { DEFAULT_INDEXABLE_ROBOTS } from '@aisaaskit/kit/seo'
import { classifyTraffic } from '@aisaaskit/kit/tracking'

const here = fileURLToPath(new URL('.', import.meta.url))
const indexHtml = readFileSync(resolve(here, '..', 'index.html'), 'utf8')

describe('{{APP_SLUG}} core tool & isomorphic React SSR', () => {
  it('scores structured content deterministically', () => {
    const res = runAnalysis(
      {
        input: '# Heading\nThis sample page provides clear details and links to https://example.com for instant verification.',
        mode: 'quick',
      },
      'op-test-001',
    )
    expect(res.score).toBeGreaterThanOrEqual(70)
    expect(res.operation_id).toBe('op-test-001')
  })

  it('executes analyzeTool through @aisaaskit/core defineAction contract', async () => {
    const res = await analyzeTool.execute(
      { requestId: 'req-test-001', operationId: 'op-test-002' },
      {
        input: '# Heading\nThis sample page provides clear details and links to https://example.com for instant verification.',
        mode: 'quick',
      },
    )
    expect(res.ok).toBe(true)
    expect(res.terminal).toBe('done')
    expect(res.data.score).toBeGreaterThanOrEqual(70)
    expect(res.data.operation_id).toBe('op-test-002')
  })

  it('isolates utm_source=qa traffic as internal', () => {
    const req = new Request('https://example.com/e?utm_source=qa', { method: 'POST' })
    const res = classifyTraffic(req, {
      event_name: 'tool_started',
      visitor_id: 'user-123',
      path: '/',
      props: {},
    })
    expect(res.is_internal).toBe(true)
    expect(res.traffic).toBe('internal')
  })

  it('prerenders isomorphic React SSR for /, /pricing, /about, /privacy, /terms, and /refund-policy with max-image-preview:large and >= 80 SSR words', () => {
    expect(PRERENDER_ROUTES).toContain('/refund-policy')
    for (const path of ['/', '/pricing', '/about', '/privacy', '/terms', '/refund-policy']) {
      expect(isKnownAppRoute(path)).toBe(true)
      const ssrHtml = render(path)
      expect(ssrHtml).not.toContain('ssr-shell')
      const html = enrichHtmlForRoute(indexHtml, path, false, ssrHtml)
      expect(html).toContain(`<meta name="robots" content="${DEFAULT_INDEXABLE_ROBOTS}" />`)
      expect(html).toContain('max-image-preview:large')
      expect(html).toContain(`<link rel="canonical" href="https://{{DOMAIN}}${path}" />`)
      expect(html).toMatch(/<h1\b[^>]*>/)
      expect(html).toContain('href="/refund-policy"')
      const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(html)
      expect(titleMatch).not.toBeNull()
      expect((titleMatch?.[1] ?? '').length).toBeLessThanOrEqual(60)
      const visibleText = html
        .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      expect(visibleText).not.toMatch(/\bundefined\b/)
      expect(visibleText.split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(80)
    }

    expect(isKnownAppRoute('/unknown-route')).toBe(false)
    const notFoundHtml = enrichHtmlForRoute(indexHtml, '/unknown-route', false, render('/unknown-route'))
    expect(notFoundHtml).toContain('<meta name="robots" content="noindex, nofollow" />')
    expect(notFoundHtml).toMatch(/<h1\b[^>]*>Page Not Found<\/h1>/)
  })

  it('merges conflicting Tailwind classes via tailwind-merge in cn()', () => {
    expect(cn('block px-2', 'flex px-4')).toBe('flex px-4')
    expect(cn('border-zinc-200', 'border-zinc-950')).toBe('border-zinc-950')
    expect(cn('px-2', false, null, undefined, 'px-4')).toBe('px-4')
  })

  it('blocks direct requests to /spa-shell.html and /spa-shell with HTTP 404 noindex', async () => {
    for (const blockedPath of ['/spa-shell.html', '/spa-shell', '/SPA-SHELL.HTML']) {
      const res = await app.request(`https://example.com${blockedPath}`)
      expect(res.status).toBe(404)
      expect(res.headers.get('x-robots-tag') || '').toContain('noindex')
    }
  })

  it('allows repeatable top-up credit packs for active Pro users and formats pack pricing', () => {
    const creditsPack = {
      id: 'credits_pack',
      label: 'Credits Pack (1,000)',
      configured: true,
      interval: 'one_time',
      amount_cents: 1500,
      credits: 1000,
      repeatable: true,
      grants_pro: false,
    }
    expect(formatPlanPrice(creditsPack, 'credits_pack')).toEqual({
      price: '$15',
      suffix: 'one-time',
    })
    expect(isPlanCheckoutBlocked(true, 'pro_monthly', 'credits_pack', creditsPack)).toBe(false)
    const cta = getBillingPlanCtaState({
      planId: 'credits_pack',
      plan: creditsPack,
      configured: true,
      pro: true,
      activePlan: 'pro_monthly',
      busyPlan: null,
      defaultLabel: 'Buy Credits Pack (1,000)',
    })
    expect(cta.disabled).toBe(false)
    expect(cta.checkoutBlocked).toBe(false)
    expect(cta.label).toBe('Buy Credits Pack (1,000)')
  })

  it('formats order amounts using ISO currency minor-unit exponents and treats active non-repeatable extra plans as Current Plan', () => {
    expect(formatOrderAmount(1900, 'USD')).toBe('$19.00')
    expect(formatOrderAmount(1900)).toBe('$19.00')
    expect(formatOrderAmount(1900, 'eur')).toBe('€19.00')
    expect(formatOrderAmount(2550, 'GBP')).toBe('£25.50')
    expect(formatOrderAmount(12000, 'JPY')).toBe('¥12,000')
    expect(formatOrderAmount(15000, 'KRW')).toBe('₩15,000')
    expect(formatOrderAmount(12500, 'KWD')).toMatch(/KWD\s+12\.500/)
    expect(formatOrderAmount(12000, 'UNKNOWN')).toBe('12000')
    expect(formatOrderAmount(undefined, 'USD')).toBe('—')

    const annualPlan = {
      id: 'pro_annual',
      label: 'Pro Annual',
      configured: true,
      mode: 'subscription',
      interval: 'year',
      amount_cents: 18000,
    }
    expect(isPlanActive(true, 'pro_annual', 'pro_annual')).toBe(true)
    const annualCta = getBillingPlanCtaState({
      planId: 'pro_annual',
      plan: annualPlan,
      configured: true,
      pro: true,
      activePlan: 'pro_annual',
      busyPlan: null,
      defaultLabel: 'Choose Pro Annual',
    })
    expect(annualCta).toMatchObject({
      isActive: true,
      checkoutBlocked: true,
      disabled: true,
      label: 'Current Plan',
      showManageLink: true,
    })
  })
})
