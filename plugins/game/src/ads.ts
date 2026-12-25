import type { Verdict } from '@aisaaskit/core/contracts'
import type { AdProvider } from './types.js'

export interface AdSnippetConfig {
  adProvider: AdProvider
  publisherId?: string
  slotId?: string
  isKidsOrSchoolPage?: boolean
  gpcEnabled?: boolean
  isQaTraffic?: boolean
}

export interface GeneratedAdSnippet {
  enabled: boolean
  provider: AdProvider
  reason: string | null
  headHtml: string
  slotHtml: string
  requiresAdsTxt: boolean
}

/**
 * Atomic single-provider ad generator.
 * Guarantees zero ad scripts on kids/school pages, GPC, and QA traffic,
 * and ensures only a single ad_provider is ever emitted.
 */
export function generateAdSnippet(config: AdSnippetConfig): GeneratedAdSnippet {
  if (config.isKidsOrSchoolPage) {
    return {
      enabled: false,
      provider: 'none',
      reason: 'kids_or_school_page_zero_ads',
      headHtml: '',
      slotHtml: '',
      requiresAdsTxt: false,
    }
  }
  if (config.gpcEnabled) {
    return {
      enabled: false,
      provider: 'none',
      reason: 'gpc_privacy_signal',
      headHtml: '',
      slotHtml: '',
      requiresAdsTxt: false,
    }
  }
  if (config.isQaTraffic) {
    return {
      enabled: false,
      provider: 'none',
      reason: 'qa_internal_traffic',
      headHtml: '',
      slotHtml: '',
      requiresAdsTxt: false,
    }
  }

  switch (config.adProvider) {
    case 'none':
      return {
        enabled: false,
        provider: 'none',
        reason: 'disabled',
        headHtml: '',
        slotHtml: '',
        requiresAdsTxt: false,
      }
    case 'adsense': {
      const pub = config.publisherId ?? 'ca-pub-0000000000000000'
      const slot = config.slotId ?? '0000000000'
      return {
        enabled: true,
        provider: 'adsense',
        reason: null,
        headHtml: `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${pub}" crossorigin="anonymous"></script>`,
        slotHtml: `<ins class="adsbygoogle" style="display:block" data-ad-client="${pub}" data-ad-slot="${slot}" data-ad-format="auto"></ins>`,
        requiresAdsTxt: true,
      }
    }
    case 'h5_ads': {
      const pub = config.publisherId ?? 'ca-pub-0000000000000000'
      return {
        enabled: true,
        provider: 'h5_ads',
        reason: null,
        headHtml: `<script async data-ad-frequency-hint="180s" src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${pub}" crossorigin="anonymous"></script><script>window.adsbygoogle=window.adsbygoogle||[];window.adBreak=window.adConfig=function(o){adsbygoogle.push(o);};</script>`,
        slotHtml: '',
        requiresAdsTxt: true,
      }
    }
    case 'portal_interstitial':
      return {
        enabled: true,
        provider: 'portal_interstitial',
        reason: null,
        headHtml: '<!-- portal SDK handles interstitial via GameBridge -->',
        slotHtml: '',
        requiresAdsTxt: false,
      }
    case 'minigame_rewarded':
      return {
        enabled: true,
        provider: 'minigame_rewarded',
        reason: null,
        headHtml: '<!-- mini-game rewarded video handled via GameBridge -->',
        slotHtml: '',
        requiresAdsTxt: false,
      }
  }
}

export interface PageAdArtifact {
  path: string
  html: string
  isKidsOrSchool?: boolean
}

export interface AdSlotTelemetry {
  rendered: number
  loaded: number
  filled: number
}

export interface GeoAsnRpmRow {
  country: string
  asn: number
  asOrg: string
  impressions: number
  revenueUsd: number
}

export interface AdsAuditFinding {
  code:
    | 'STRIP_ADSENSE_RESIDUE'
    | 'MULTIPLE_AD_PROVIDERS'
    | 'KIDS_SCHOOL_PAGE_ADS'
    | 'MISSING_ADS_TXT'
    | 'ADS_TXT_PUBLISHER_MISMATCH'
    | 'AD_FILL_LOSS_HIGH'
    | 'LOW_RPM_GEO_ASN_ANOMALY'
  severity: 'error' | 'warning'
  message: string
  details?: Record<string, unknown>
}

export interface AdsAuditInput {
  adProvider: AdProvider
  publisherId?: string
  adsTxtContent?: string | null
  pages?: readonly PageAdArtifact[]
  sourceFiles?: Record<string, string>
  slotTelemetry?: AdSlotTelemetry
  geoAsnTelemetry?: readonly GeoAsnRpmRow[]
  maxFillLossRatio?: number
  minLoadRate?: number
  minEffectiveRpmUsd?: number
  lowRpmTrafficShareThreshold?: number
}

export interface GeoAsnRpmMetric extends GeoAsnRpmRow {
  effectiveRpmUsd: number
  trafficShare: number
  isSchoolOrEducationAsn: boolean
}

export interface AdsAuditReport {
  ok: boolean
  verdict: Verdict
  adProvider: AdProvider
  findings: AdsAuditFinding[]
  metrics: {
    renderToLoadRate: number | null
    renderToFillRate: number | null
    overallLossRatio: number | null
    effectiveRpmBySegment: GeoAsnRpmMetric[]
  }
}

const STRIP_ADSENSE_RESIDUE_PATTERN =
  /\b(?:stripAdsense|strip_adsense|removeAdsense|remove_adsense|strip-adsense)\b/i

const AD_SCRIPT_MARKERS: ReadonlyArray<{ provider: string; pattern: RegExp }> = [
  { provider: 'adsense', pattern: /pagead2\.googlesyndication\.com|class=["'][^"']*adsbygoogle/i },
  { provider: 'adsterra', pattern: /highperformanceformat\.com|profitablecpmrate\.com|adsterra/i },
  { provider: 'ezoic', pattern: /ezojs\.com|ezoic/i },
  { provider: 'mediavine', pattern: /scripts\.mediavine\.com/i },
]

const ANY_AD_MARKER_PATTERN =
  /pagead2\.googlesyndication\.com|adsbygoogle|data-ad-slot|adBreak\s*\(|adsterra|highperformanceformat\.com|ezojs\.com/i

const KIDS_SCHOOL_PATH_PATTERN = /(?:^|\/)(?:kids|children|school|edu-kids)(?:\/|$)/i
const SCHOOL_ASN_ORG_PATTERN = /\b(?:school|k-?12|district|unified school|board of education|academy|university|college|education)\b/i

export function auditAdsConfig(input: AdsAuditInput): AdsAuditReport {
  const findings: AdsAuditFinding[] = []
  const maxFillLossRatio = input.maxFillLossRatio ?? 0.45
  const minLoadRate = input.minLoadRate ?? 0.7
  const minEffectiveRpmUsd = input.minEffectiveRpmUsd ?? 0.5
  const lowRpmTrafficShareThreshold = input.lowRpmTrafficShareThreshold ?? 0.15

  // 1. Detect leftover stripAdsense residue across source files and pages
  const allSources: Array<{ file: string; content: string }> = []
  if (input.sourceFiles) {
    for (const [file, content] of Object.entries(input.sourceFiles)) {
      allSources.push({ file, content })
    }
  }
  if (input.pages) {
    for (const page of input.pages) {
      allSources.push({ file: page.path, content: page.html })
    }
  }

  for (const src of allSources) {
    if (STRIP_ADSENSE_RESIDUE_PATTERN.test(src.content)) {
      findings.push({
        code: 'STRIP_ADSENSE_RESIDUE',
        severity: 'error',
        message: `Leftover stripAdsense residue detected in "${src.file}" (can silently strip active ad provider)`,
        details: { file: src.file, adProvider: input.adProvider },
      })
    }
  }

  // 2. Check pages for kids/school zero-ad rule & single ad_provider atomicity
  if (input.pages) {
    for (const page of input.pages) {
      const isKids = page.isKidsOrSchool === true || KIDS_SCHOOL_PATH_PATTERN.test(page.path)
      if (isKids && ANY_AD_MARKER_PATTERN.test(page.html)) {
        findings.push({
          code: 'KIDS_SCHOOL_PAGE_ADS',
          severity: 'error',
          message: `Kids/school page "${page.path}" contains ad scripts or slots (zero-ad policy violated)`,
          details: { path: page.path },
        })
      }

      const detectedProviders = AD_SCRIPT_MARKERS.filter((m) => m.pattern.test(page.html)).map(
        (m) => m.provider,
      )
      if (detectedProviders.length > 1) {
        findings.push({
          code: 'MULTIPLE_AD_PROVIDERS',
          severity: 'error',
          message: `Page "${page.path}" mixes multiple ad providers (${detectedProviders.join(', ')}); enforce single ad_provider`,
          details: { path: page.path, detectedProviders },
        })
      }
    }
  }

  // 3. Check ads.txt when using Google AdSense or H5 Games Ads
  if (input.adProvider === 'adsense' || input.adProvider === 'h5_ads') {
    if (!input.adsTxtContent || input.adsTxtContent.trim().length === 0) {
      findings.push({
        code: 'MISSING_ADS_TXT',
        severity: 'error',
        message: `Missing /ads.txt required for ad_provider="${input.adProvider}"`,
        details: { adProvider: input.adProvider },
      })
    } else if (input.publisherId) {
      const cleanPub = input.publisherId.replace(/^ca-/, '')
      if (!input.adsTxtContent.includes(cleanPub)) {
        findings.push({
          code: 'ADS_TXT_PUBLISHER_MISMATCH',
          severity: 'error',
          message: `/ads.txt does not declare publisher ID "${cleanPub}"`,
          details: { publisherId: cleanPub },
        })
      }
    }
  }

  // 4. Analyze rendered -> loaded -> fill loss ratio
  let renderToLoadRate: number | null = null
  let renderToFillRate: number | null = null
  let overallLossRatio: number | null = null

  if (input.slotTelemetry && input.slotTelemetry.rendered > 0) {
    const { rendered, loaded, filled } = input.slotTelemetry
    renderToLoadRate = Number((loaded / rendered).toFixed(4))
    renderToFillRate = Number((filled / rendered).toFixed(4))
    overallLossRatio = Number((1 - filled / rendered).toFixed(4))

    if (rendered >= 20 && (overallLossRatio > maxFillLossRatio || renderToLoadRate < minLoadRate)) {
      findings.push({
        code: 'AD_FILL_LOSS_HIGH',
        severity: 'warning',
        message: `High ad funnel loss: rendered=${rendered}, loadRate=${(renderToLoadRate * 100).toFixed(1)}%, fillRate=${(renderToFillRate * 100).toFixed(1)}% (loss ${(overallLossRatio * 100).toFixed(1)}%)`,
        details: {
          rendered,
          loaded,
          filled,
          renderToLoadRate,
          renderToFillRate,
          overallLossRatio,
        },
      })
    }
  }

  // 5. Analyze country / ASN effective RPM anomalies
  const effectiveRpmBySegment: GeoAsnRpmMetric[] = []
  if (input.geoAsnTelemetry && input.geoAsnTelemetry.length > 0) {
    const totalImpressions = input.geoAsnTelemetry.reduce((sum, row) => sum + row.impressions, 0)
    for (const row of input.geoAsnTelemetry) {
      const effectiveRpmUsd =
        row.impressions > 0 ? Number(((row.revenueUsd / row.impressions) * 1000).toFixed(4)) : 0
      const trafficShare =
        totalImpressions > 0 ? Number((row.impressions / totalImpressions).toFixed(4)) : 0
      const isSchoolOrEducationAsn = SCHOOL_ASN_ORG_PATTERN.test(row.asOrg)
      const metric: GeoAsnRpmMetric = {
        ...row,
        effectiveRpmUsd,
        trafficShare,
        isSchoolOrEducationAsn,
      }
      effectiveRpmBySegment.push(metric)

      if (
        row.impressions >= 100 &&
        trafficShare >= lowRpmTrafficShareThreshold &&
        effectiveRpmUsd < minEffectiveRpmUsd
      ) {
        findings.push({
          code: 'LOW_RPM_GEO_ASN_ANOMALY',
          severity: 'warning',
          message: `Low effective RPM ($${effectiveRpmUsd.toFixed(2)}) for ${row.country} / AS${row.asn} (${row.asOrg}) accounting for ${(trafficShare * 100).toFixed(1)}% of impressions`,
          details: {
            country: row.country,
            asn: row.asn,
            asOrg: row.asOrg,
            effectiveRpmUsd,
            trafficShare,
            isSchoolOrEducationAsn,
          },
        })
      }
    }
  }

  const hasErrors = findings.some((f) => f.severity === 'error')
  return {
    ok: !hasErrors,
    verdict: hasErrors ? 'failed' : 'passed',
    adProvider: input.adProvider,
    findings,
    metrics: {
      renderToLoadRate,
      renderToFillRate,
      overallLossRatio,
      effectiveRpmBySegment,
    },
  }
}
