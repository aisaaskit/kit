import { describe, expect, it, vi } from 'vitest'
import {
  runCompetitorSpy,
  runCompetitorSpyBatch,
  type FetchLike,
} from '../services/discover/index.js'

describe('discover spy: pricing page follow-up & SaaS monetization signals (TK-70745b65c5af)', () => {
  it('follows same-origin HTML pricing link (skipping .md) to detect billing providers and SaaS tiers', async () => {
    const fetchedUrls: string[] = []
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      fetchedUrls.push(u)
      if (u === 'https://saas.example/' || u === 'https://saas.example') {
        return new Response(
          `<!doctype html><html><head><title>SaaS Example</title></head><body>
            <h1>Lead Enrichment</h1>
            <a href="/pricing.md">Pricing Markdown</a>
            <a href="/pricing">Pricing</a>
          </body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      if (u === 'https://saas.example/pricing') {
        return new Response(
          `<!doctype html><html><head><title>Pricing | SaaS Example</title>
            <script src="https://js.stripe.com/v3/"></script>
          </head><body>
            <h1>Simple Pricing</h1>
            <div>Free plan: $ 0 /mo — start for free</div>
            <div>Pro: $ 49 /mo billed monthly</div>
            <div>Pay as you go credit pack: $100 for 10,000 credits</div>
            <div>Enterprise plan — Contact sales for custom pricing</div>
          </body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    const report = await runCompetitorSpy('https://saas.example', { fetchImpl: mockFetch })
    expect(report.seo_geo?.has_pricing_link).toBe(true)
    expect(fetchedUrls).toContain('https://saas.example/pricing')
    expect(fetchedUrls).not.toContain('https://saas.example/pricing.md')

    expect(report.monetization).toEqual(
      expect.arrayContaining(['Stripe', 'SaaS Subscription', 'PAYG / Credits', 'Freemium', 'Enterprise']),
    )
    expect(report.pricing_signals).toMatchObject({
      pricing_url: 'https://saas.example/pricing',
      pricing_page_fetched: true,
      pricing_http_status: 200,
      billing_providers: ['Stripe'],
      has_free_tier: true,
      has_subscription: true,
      has_payg_credits: true,
      has_enterprise: true,
    })
    expect(report.pricing_signals?.models).toEqual(
      expect.arrayContaining(['SaaS Subscription', 'PAYG / Credits', 'Freemium', 'Enterprise']),
    )
    expect(report.pricing_signals?.detected_prices).toEqual(
      expect.arrayContaining(['$0/mo', '$49/mo', '$100']),
    )
  })

  it('populates monetization and batch comparison.monetization_signals for SSR SaaS pricing pages without checkout scripts', async () => {
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u === 'https://alpha.example/' || u === 'https://alpha.example') {
        return new Response(
          `<html><head><title>Alpha</title></head><body><h1>Alpha</h1><a href="/plans-pricing">Pricing</a></body></html>`,
          { status: 200 },
        )
      }
      if (u === 'https://alpha.example/plans-pricing') {
        return new Response(
          `<html><body><h1>Plans</h1><p>Starter $39/mo billed monthly</p><p>Pay-as-you-go credits available</p></body></html>`,
          { status: 200 },
        )
      }
      if (u === 'https://beta.example/' || u === 'https://beta.example') {
        return new Response(
          `<html><head><title>Beta</title></head><body><h1>Beta</h1><a href="https://beta.example/pricing">See Pricing</a></body></html>`,
          { status: 200 },
        )
      }
      if (u === 'https://beta.example/pricing') {
        return new Response(
          `<html><body><h1>Pricing</h1><script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script><p>Free tier $0/mo</p><p>Growth $89/mo</p></body></html>`,
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    const batch = await runCompetitorSpyBatch(['https://alpha.example', 'https://beta.example'], {
      fetchImpl: mockFetch,
    })
    expect(batch.succeeded).toBe(2)
    expect(batch.comparison.monetization_signals).toMatchObject({
      'SaaS Subscription': 2,
      'PAYG / Credits': 1,
      Paddle: 1,
      Freemium: 1,
    })
    expect(batch.comparison.pricing_signals[0]).toMatchObject({
      url: 'https://alpha.example',
      has_pricing_link: true,
      pricing_url: 'https://alpha.example/plans-pricing',
      has_subscription: true,
      has_payg_credits: true,
    })
    expect(batch.comparison.pricing_signals[1]).toMatchObject({
      url: 'https://beta.example',
      has_pricing_link: true,
      pricing_url: 'https://beta.example/pricing',
      has_free_tier: true,
      has_subscription: true,
    })
  })

  it('refuses cross-origin or private pricing links and falls back safely to same-origin /pricing', async () => {
    const fetchedUrls: string[] = []
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      fetchedUrls.push(u)
      if (u === 'https://guard.example/' || u === 'https://guard.example') {
        return new Response(
          `<html><head><title>Guard</title></head><body>
            <a href="http://169.254.169.254/pricing">Internal</a>
            <a href="https://evil-other.example/pricing">External</a>
          </body></html>`,
          { status: 200 },
        )
      }
      if (u === 'https://guard.example/pricing') {
        return new Response(
          `<html><body><p>Pro Plan $29/mo</p></body></html>`,
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    }

    const report = await runCompetitorSpy('https://guard.example', { fetchImpl: mockFetch })
    expect(fetchedUrls.some((u) => u.includes('169.254.169.254'))).toBe(false)
    expect(fetchedUrls.some((u) => u.includes('evil-other.example'))).toBe(false)
    expect(fetchedUrls).toContain('https://guard.example/pricing')
    expect(report.monetization).toContain('SaaS Subscription')
    expect(report.pricing_signals?.pricing_url).toBe('https://guard.example/pricing')
  })

  it('does not fetch /pricing when has_pricing_link is false and avoids duplicate fetch when target is already /pricing', async () => {
    const fetchedUrls: string[] = []
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const u = String(input)
      fetchedUrls.push(u)
      if (u === 'https://noprice.example/' || u === 'https://noprice.example') {
        return new Response('<html><head><title>Blog</title></head><body><h1>Blog</h1></body></html>', {
          status: 200,
        })
      }
      if (u === 'https://direct.example/pricing') {
        return new Response(
          '<html><head><title>Direct Pricing</title></head><body><a href="/pricing">Pricing</a><p>$19/mo</p></body></html>',
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    })

    const noPrice = await runCompetitorSpy('https://noprice.example', {
      fetchImpl: mockFetch as unknown as FetchLike,
    })
    expect(noPrice.seo_geo?.has_pricing_link).toBe(false)
    expect(fetchedUrls.some((u) => u.includes('noprice.example/pricing'))).toBe(false)
    expect(noPrice.pricing_signals?.pricing_page_fetched).toBe(false)

    fetchedUrls.length = 0
    const direct = await runCompetitorSpy('https://direct.example/pricing', {
      fetchImpl: mockFetch as unknown as FetchLike,
    })
    const pricingFetches = fetchedUrls.filter((u) => u === 'https://direct.example/pricing')
    expect(pricingFetches).toHaveLength(1)
    expect(direct.pricing_signals?.pricing_page_fetched).toBe(true)
    expect(direct.monetization).toContain('SaaS Subscription')
  })
})
