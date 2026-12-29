import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODES } from '@aisaaskit/contracts'
import { runCli } from '../index.js'
import {
  runCompetitorSpy,
  runCompetitorSpyBatch,
  type FetchLike,
} from '../services/discover/index.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('discover spy WAF / bot challenge detection (TK-160eac3189ca)', () => {
  it('flags Cloudflare HTTP 403 challenge page as blocked_by_waf with seo_geo: null', async () => {
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u === 'https://www.onlinelabels.com/' || u === 'https://www.onlinelabels.com') {
        return new Response(
          `<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body><div id="cf-wrapper">Enable JavaScript and cookies to continue</div><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></body></html>`,
          {
            status: 403,
            headers: {
              'content-type': 'text/html; charset=UTF-8',
              server: 'cloudflare',
              'cf-ray': '8f1234567890abcd-FRA',
              'cf-mitigated': 'challenge',
            },
          },
        )
      }
      return new Response('Forbidden', { status: 403 })
    }

    const report = await runCompetitorSpy('https://www.onlinelabels.com', { fetchImpl: mockFetch })
    expect(report.http_status).toBe(403)
    expect(report.blocked_by_waf).toBe(true)
    expect(report.waf_provider).toBe('cloudflare')
    expect(report.unverified).toBe(true)
    expect(report.seo_geo).toBeNull()
    expect(report.pricing_signals).toBeNull()
    expect(report.monetization).toEqual([])
    expect(report.tech_stack).toContain('Cloudflare')
  })

  it('flags Vercel HTTP 429 Security Checkpoint as blocked_by_waf with waf_provider: vercel', async () => {
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u === 'https://www.gradewithai.com/' || u === 'https://www.gradewithai.com') {
        return new Response(
          `<!DOCTYPE html><html><head><title>Vercel Security Checkpoint</title></head><body><p>We're verifying your browser</p></body></html>`,
          {
            status: 429,
            headers: {
              'content-type': 'text/html',
              server: 'Vercel',
              'x-vercel-id': 'fra1::abcd1234',
              'x-vercel-mitigated': 'challenge',
            },
          },
        )
      }
      return new Response('Too Many Requests', { status: 429 })
    }

    const report = await runCompetitorSpy('https://www.gradewithai.com', { fetchImpl: mockFetch })
    expect(report.http_status).toBe(429)
    expect(report.blocked_by_waf).toBe(true)
    expect(report.waf_provider).toBe('vercel')
    expect(report.unverified).toBe(true)
    expect(report.seo_geo).toBeNull()
    expect(report.pricing_signals).toBeNull()
  })

  it('flags HTTP 503 generic WAF and HTTP 200 bot challenge interstitials without false-positiving normal CF/Vercel 200 pages', async () => {
    const generic503Fetch: FetchLike = async () =>
      new Response('<html><head><title>Service Unavailable</title></head><body>Please wait</body></html>', {
        status: 503,
      })
    const rep503 = await runCompetitorSpy('https://busy.example', { fetchImpl: generic503Fetch })
    expect(rep503.http_status).toBe(503)
    expect(rep503.blocked_by_waf).toBe(true)
    expect(rep503.waf_provider).toBe('unknown')
    expect(rep503.unverified).toBe(true)
    expect(rep503.seo_geo).toBeNull()

    const challenge200Fetch: FetchLike = async () =>
      new Response(
        '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={};</script></body></html>',
        { status: 200, headers: { server: 'cloudflare', 'cf-ray': 'abc123' } },
      )
    const rep200Challenge = await runCompetitorSpy('https://soft-challenge.example', {
      fetchImpl: challenge200Fetch,
    })
    expect(rep200Challenge.blocked_by_waf).toBe(true)
    expect(rep200Challenge.waf_provider).toBe('cloudflare')
    expect(rep200Challenge.seo_geo).toBeNull()

    const healthyCfFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.endsWith('/robots.txt')) {
        return new Response('User-agent: *\nAllow: /\n', { status: 200 })
      }
      if (u.endsWith('/llms.txt') || u.endsWith('/ads.txt') || u.endsWith('/sitemap.xml')) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response(
        '<!doctype html><html><head><title>Healthy CF Site</title><link rel="canonical" href="https://healthy.example/"></head><body><h1>Welcome</h1></body></html>',
        { status: 200, headers: { server: 'cloudflare', 'cf-ray': '999aaa' } },
      )
    }
    const repHealthy = await runCompetitorSpy('https://healthy.example', { fetchImpl: healthyCfFetch })
    expect(repHealthy.blocked_by_waf).toBe(false)
    expect(repHealthy.waf_provider).toBeNull()
    expect(repHealthy.unverified).toBe(false)
    expect(repHealthy.seo_geo).not.toBeNull()
    expect(repHealthy.seo_geo?.has_canonical).toBe(true)
    expect(repHealthy.seo_geo?.has_robots_txt).toBe(true)
  })

  it('marks WAF-blocked targets as ok: false in batch mode and excludes them from SEO/GEO comparison aggregates', async () => {
    const mockFetch: FetchLike = async (input) => {
      const u = String(input)
      if (u.startsWith('https://good.example')) {
        if (u.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 })
        if (u.endsWith('/llms.txt')) return new Response('# Good Example\nThis is a valid llms.txt file.', { status: 200 })
        if (u.endsWith('/ads.txt') || u.endsWith('/sitemap.xml')) return new Response('Not Found', { status: 404 })
        return new Response(
          '<!doctype html><html><head><title>Good SaaS</title><link rel="canonical" href="https://good.example/"><script type="application/ld+json">{"@type":"SoftwareApplication"}</script></head><body><h1>Good</h1></body></html>',
          { status: 200 },
        )
      }
      if (u.startsWith('https://cf-blocked.example')) {
        return new Response('<html><head><title>Just a moment...</title></head><body>Challenge</body></html>', {
          status: 403,
          headers: { server: 'cloudflare', 'cf-ray': '111222' },
        })
      }
      if (u.startsWith('https://vercel-blocked.example')) {
        return new Response('<html><head><title>Vercel Security Checkpoint</title></head><body>Verify</body></html>', {
          status: 429,
          headers: { server: 'Vercel', 'x-vercel-id': 'iad1::xyz' },
        })
      }
      return new Response('Not Found', { status: 404 })
    }

    const batch = await runCompetitorSpyBatch(
      ['https://good.example', 'https://cf-blocked.example', 'https://vercel-blocked.example'],
      { fetchImpl: mockFetch },
    )
    expect(batch.total).toBe(3)
    expect(batch.succeeded).toBe(1)
    expect(batch.failed).toBe(2)

    const goodItem = batch.results.find((r) => r.url === 'https://good.example')
    const cfItem = batch.results.find((r) => r.url === 'https://cf-blocked.example')
    const vercelItem = batch.results.find((r) => r.url === 'https://vercel-blocked.example')

    expect(goodItem?.ok).toBe(true)
    expect(goodItem?.data?.blocked_by_waf).toBe(false)
    expect(goodItem?.data?.seo_geo?.has_canonical).toBe(true)

    expect(cfItem?.ok).toBe(false)
    expect(cfItem?.data?.blocked_by_waf).toBe(true)
    expect(cfItem?.data?.waf_provider).toBe('cloudflare')
    expect(cfItem?.data?.seo_geo).toBeNull()
    expect(cfItem?.error).toMatch(/waf/i)

    expect(vercelItem?.ok).toBe(false)
    expect(vercelItem?.data?.blocked_by_waf).toBe(true)
    expect(vercelItem?.data?.waf_provider).toBe('vercel')
    expect(vercelItem?.data?.seo_geo).toBeNull()

    expect(batch.comparison.titles).toHaveLength(1)
    expect(batch.comparison.seo_geo_coverage.has_canonical).toBe(1)
    expect(batch.comparison.seo_geo_coverage.has_llms_txt).toBe(1)
    expect(batch.comparison.avg_title_length).toBe('Good SaaS'.length)
  })

  it('returns ok: false, status: blocked, verdict: inconclusive and preserves WAF report in CLI discover spy --json', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('<html><head><title>Just a moment...</title></head><body>Cloudflare challenge</body></html>', {
          status: 403,
          headers: { server: 'cloudflare', 'cf-ray': 'cf-test-123' },
        }),
      ),
    )

    const res = await runCli(['discover', 'spy', '--url', 'https://www.onlinelabels.com', '--json'])
    expect(res.exitCode).toBe(EXIT_CODES.FORBIDDEN)
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      status: string
      verdict: string
      error: { code: string } | null
      data: {
        http_status: number
        blocked_by_waf: boolean
        waf_provider: string | null
        unverified: boolean
        seo_geo: unknown
      } | null
    }
    expect(parsed.ok).toBe(false)
    expect(parsed.status).toBe('blocked')
    expect(parsed.verdict).toBe('inconclusive')
    expect(parsed.error?.code).toBe('DISCOVER_SPY_WAF_BLOCKED')
    expect(parsed.data?.http_status).toBe(403)
    expect(parsed.data?.blocked_by_waf).toBe(true)
    expect(parsed.data?.waf_provider).toBe('cloudflare')
    expect(parsed.data?.unverified).toBe(true)
    expect(parsed.data?.seo_geo).toBeNull()
  })
})
