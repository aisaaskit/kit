import { describe, expect, it } from 'vitest'
import { auditAdsConfig } from '../services/game/index.js'

describe('auditAdsConfig', () => {
  it('catches leftover stripAdsense residue, kids-page ads, missing ads.txt, fill loss & low-RPM country/ASN anomalies', () => {
    const report = auditAdsConfig({
      adProvider: 'adsense',
      publisherId: 'ca-pub-9999888877776666',
      adsTxtContent: null,
      sourceFiles: {
        'scripts/build-site.mjs': 'function stripAdsense(html) { return html.replace(/adsbygoogle/g, "") }',
      },
      pages: [
        {
          path: '/kids/alphabet-match/',
          isKidsOrSchool: true,
          html: '<html><script src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script></html>',
        },
        {
          path: '/games/water-sort/',
          html: '<html><script src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script><script src="https://highperformanceformat.com/invoke.js"></script></html>',
        },
      ],
      slotTelemetry: {
        rendered: 100,
        loaded: 55,
        filled: 32,
      },
      geoAsnTelemetry: [
        {
          country: 'US',
          asn: 7922,
          asOrg: 'Comcast Cable Communications',
          impressions: 600,
          revenueUsd: 3.6, // $6.00 RPM
        },
        {
          country: 'US',
          asn: 33287,
          asOrg: 'Unified School District K-12 Network',
          impressions: 300,
          revenueUsd: 0.03, // $0.10 RPM (30% share -> school network anomaly!)
        },
        {
          country: 'IN',
          asn: 55836,
          asOrg: 'Reliance Jio Infocomm',
          impressions: 200,
          revenueUsd: 0.04, // $0.20 RPM (18% share -> low RPM country anomaly!)
        },
      ],
    })

    expect(report.ok).toBe(false)
    expect(report.verdict).toBe('failed')
    const codes = report.findings.map((f) => f.code)
    expect(codes).toContain('STRIP_ADSENSE_RESIDUE')
    expect(codes).toContain('KIDS_SCHOOL_PAGE_ADS')
    expect(codes).toContain('MULTIPLE_AD_PROVIDERS')
    expect(codes).toContain('MISSING_ADS_TXT')
    expect(codes).toContain('AD_FILL_LOSS_HIGH')
    expect(codes).toContain('LOW_RPM_GEO_ASN_ANOMALY')

    expect(report.metrics.renderToLoadRate).toBe(0.55)
    expect(report.metrics.renderToFillRate).toBe(0.32)
    expect(report.metrics.overallLossRatio).toBe(0.68)
    const schoolMetric = report.metrics.effectiveRpmBySegment.find((s) => s.asn === 33287)
    expect(schoolMetric?.isSchoolOrEducationAsn).toBe(true)
    expect(schoolMetric?.effectiveRpmUsd).toBe(0.1)
  })

  it('passes clean single-provider AdSense configuration with healthy RPM & fill rates', () => {
    const report = auditAdsConfig({
      adProvider: 'adsense',
      publisherId: 'ca-pub-1234567890123456',
      adsTxtContent: 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n',
      pages: [
        {
          path: '/games/water-sort/',
          html: '<html><script src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script></html>',
        },
        {
          path: '/kids/memory-match/',
          isKidsOrSchool: true,
          html: '<html><body>Clean kids game</body></html>',
        },
      ],
      slotTelemetry: { rendered: 100, loaded: 92, filled: 78 },
      geoAsnTelemetry: [
        { country: 'US', asn: 7922, asOrg: 'Comcast', impressions: 1000, revenueUsd: 4.5 },
      ],
    })

    expect(report.ok).toBe(true)
    expect(report.verdict).toBe('passed')
    expect(report.findings).toHaveLength(0)
  })
})
