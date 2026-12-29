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

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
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
      const pub = escapeHtmlAttr(config.publisherId ?? 'ca-pub-0000000000000000')
      const slot = escapeHtmlAttr(config.slotId ?? '0000000000')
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
      const pub = escapeHtmlAttr(config.publisherId ?? 'ca-pub-0000000000000000')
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
