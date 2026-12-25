import { describe, expect, it } from 'vitest'
import {
  auditAdsConfig,
  detectRuntimeHost,
  GameBridge,
  generateAdSnippet,
} from '../index.js'

describe('GameBridge runtime host detection, storage, audio & adBreak state machine', () => {
  it('auto-detects host in strict priority order tt -> xhs -> wx -> playgama -> poki -> cg -> gd -> web -> headless', () => {
    expect(detectRuntimeHost({ tt: {}, xhs: {}, wx: {}, bridge: {}, window: {} })).toBe('tt')
    expect(detectRuntimeHost({ xhs: {}, wx: {}, bridge: {}, window: {} })).toBe('xhs')
    expect(detectRuntimeHost({ wx: {}, bridge: {}, window: {} })).toBe('wx')
    expect(detectRuntimeHost({ bridge: {}, PokiSDK: {}, CrazyGames: {}, gdsdk: {}, window: {} })).toBe('playgama')
    expect(detectRuntimeHost({ PokiSDK: {}, CrazyGames: {}, gdsdk: {}, window: {} })).toBe('poki')
    expect(detectRuntimeHost({ window: { PokiSDK: {} }, CrazyGames: {} })).toBe('poki')
    expect(detectRuntimeHost({ CrazyGames: {}, gdsdk: {}, window: {} })).toBe('cg')
    expect(detectRuntimeHost({ gdsdk: {}, window: {} })).toBe('gd')
    expect(detectRuntimeHost({ window: {} })).toBe('web')
    expect(detectRuntimeHost({})).toBe('headless')
  })

  it('adapts window.PokiSDK (init, gameLoadingFinished, gameplayStart, gameplayStop, commercialBreak, rewardedBreak)', async () => {
    const events: string[] = []
    let suspendCalls = 0
    let resumeCalls = 0
    let grantReward = true

    const bridge = new GameBridge({
      env: {
        window: {
          AudioContext: class {
            state = 'running' as const
            suspend() {
              suspendCalls++
            }
            resume() {
              resumeCalls++
            }
          },
          PokiSDK: {
            init: async () => {
              events.push('init')
            },
            gameLoadingFinished: () => {
              events.push('gameLoadingFinished')
            },
            gameplayStart: () => {
              events.push('gameplayStart')
            },
            gameplayStop: () => {
              events.push('gameplayStop')
            },
            commercialBreak: async (onStart) => {
              onStart?.()
              events.push('commercialBreak')
            },
            rewardedBreak: async (onStart) => {
              onStart?.()
              events.push('rewardedBreak')
              return grantReward
            },
          },
        },
      },
    })

    expect(bridge.host).toBe('poki')
    bridge.getAudioContext()

    expect(await bridge.init()).toBe(true)
    // Idempotent second init() does not double-fire PokiSDK.init()
    expect(await bridge.init()).toBe(true)
    bridge.gameLoadingFinished()
    bridge.gameplayStart()
    // Duplicate gameplayStart() is deduplicated
    bridge.gameplayStart()

    const midgame = await bridge.showInterstitial('poki_midgame')
    expect(midgame).toEqual({ shown: true, rewarded: false })
    expect(suspendCalls).toBeGreaterThanOrEqual(1)
    expect(resumeCalls).toBeGreaterThanOrEqual(1)

    bridge.gameplayStart()
    const rewardedOk = await bridge.showRewardedVideo('poki_reward')
    expect(rewardedOk).toEqual({ shown: true, rewarded: true, reason: undefined })

    grantReward = false
    const rewardedSkipped = await bridge.showRewardedVideo('poki_reward')
    expect(rewardedSkipped).toEqual({ shown: true, rewarded: false, reason: 'dismissed' })

    expect(events).toEqual([
      'init',
      'gameLoadingFinished',
      'gameplayStart',
      'gameplayStop',
      'commercialBreak',
      'gameplayStart',
      'gameplayStop',
      'rewardedBreak',
      'rewardedBreak',
    ])
  })

  it('forbids direct localStorage on Playgama and uses Playgama bridge storage instead', async () => {
    const store = new Map<string, string>()
    let localStorageTouched = false
    const forbiddenLocalStorage = {
      getItem: () => {
        localStorageTouched = true
        throw new Error('localStorage is forbidden on Playgama')
      },
      setItem: () => {
        localStorageTouched = true
        throw new Error('localStorage is forbidden on Playgama')
      },
      removeItem: () => {
        localStorageTouched = true
        throw new Error('localStorage is forbidden on Playgama')
      },
    }

    const bridge = new GameBridge({
      env: {
        bridge: {
          storage: {
            get: async (k) => store.get(k) ?? null,
            set: async (k, v) => {
              store.set(k, v)
            },
            delete: async (k) => {
              store.delete(k)
            },
          },
        },
        window: { localStorage: forbiddenLocalStorage },
        localStorage: forbiddenLocalStorage,
      },
    })

    expect(bridge.host).toBe('playgama')
    await bridge.setStorageItem('high_score', '9900')
    expect(await bridge.getStorageItem('high_score')).toBe('9900')
    await bridge.removeStorageItem('high_score')
    expect(await bridge.getStorageItem('high_score')).toBeNull()
    expect(localStorageTouched).toBe(false)
  })

  it('computes capsule safe area, binds passive share, and mutes/resumes WebAudio on focus change', () => {
    let suspendCalls = 0
    let resumeCalls = 0
    let hideHandler: (() => void) | undefined
    let showHandler: (() => void) | undefined
    let shareMenuCalled = false

    const bridge = new GameBridge({
      env: {
        wx: {
          createWebAudioContext: () => ({
            state: 'running',
            suspend: () => {
              suspendCalls++
            },
            resume: () => {
              resumeCalls++
            },
          }),
          getWindowInfo: () => ({
            safeArea: { top: 44, bottom: 810, left: 0, right: 390 },
            windowHeight: 844,
            windowWidth: 390,
          }),
          getMenuButtonBoundingClientRect: () => ({ top: 48, bottom: 80, left: 290, right: 378 }),
          showShareMenu: () => {
            shareMenuCalled = true
          },
          onShareAppMessage: () => {},
          onShareTimeline: () => {},
          onHide: (cb) => {
            hideHandler = cb
          },
          onShow: (cb) => {
            showHandler = cb
          },
        },
      },
    })

    expect(bridge.getSafeAreaInsets()).toEqual({ top: 86, bottom: 34, left: 0, right: 0 })
    expect(bridge.enablePassiveShare({ title: 'Play Rune Blocks' })).toBe(true)
    expect(shareMenuCalled).toBe(true)

    bridge.getAudioContext()
    let paused = false
    bridge.bindLifecycle({
      onPause: () => {
        paused = true
      },
      onResume: () => {
        paused = false
      },
    })

    hideHandler?.()
    expect(paused).toBe(true)
    expect(bridge.isAudioMuted()).toBe(true)
    expect(suspendCalls).toBe(1)

    showHandler?.()
    expect(paused).toBe(false)
    expect(bridge.isAudioMuted()).toBe(false)
    expect(resumeCalls).toBe(1)
  })

  it('enforces 180s interstitial throttle, re-entry lock, and start deadline timeout', async () => {
    let clock = 1_000_000
    let adCalls = 0

    // 1. Throttle + normal show
    const bridge = new GameBridge({
      now: () => clock,
      interstitialThrottleMs: 180_000,
      env: {
        window: {},
        adBreak: (cfg) => {
          adCalls++
          cfg.beforeAd?.()
          cfg.afterAd?.()
          cfg.adBreakDone?.({ breakStatus: 'viewed' })
        },
      },
    })

    const first = await bridge.showInterstitial('level_1')
    expect(first.shown).toBe(true)
    expect(adCalls).toBe(1)

    // Immediate second call is throttled (< 180s)
    clock += 60_000
    const throttled = await bridge.showInterstitial('level_2')
    expect(throttled.shown).toBe(false)
    expect(throttled.reason).toBe('throttled')
    expect(adCalls).toBe(1)

    // After 180s elapsed, interstitial is allowed again
    clock += 120_000
    const second = await bridge.showInterstitial('level_3')
    expect(second.shown).toBe(true)
    expect(adCalls).toBe(2)

    // 2. Re-entry lock & start deadline timeout on hung ad SDK
    const hungBridge = new GameBridge({
      interstitialDeadlineMs: 40,
      env: {
        window: {},
        adBreak: () => {
          // Never calls beforeAd or adBreakDone (hung SDK)
        },
      },
    })
    const p1 = hungBridge.showInterstitial('hung_1')
    const p2 = hungBridge.showInterstitial('hung_2')
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r2.shown).toBe(false)
    expect(r2.reason).toBe('in_flight')
    expect(r1.shown).toBe(false)
    expect(r1.reason).toBe('start_deadline_timeout')
  })

  it('grants rewarded video reward only when isEnded !== false', async () => {
    const holder: { closeCb: ((res?: { isEnded?: boolean }) => void) | null } = { closeCb: null }
    const bridge = new GameBridge({
      env: {
        wx: {
          createRewardedVideoAd: () => ({
            load: async () => {},
            show: async () => {},
            onClose: (cb) => {
              holder.closeCb = cb
            },
          }),
        },
      },
    })

    const pRewarded = bridge.showRewardedVideo('adunit-revive')
    await Promise.resolve()
    holder.closeCb?.({ isEnded: true })
    expect(await pRewarded).toEqual({ shown: true, rewarded: true, reason: undefined })

    const pDismissed = bridge.showRewardedVideo('adunit-revive')
    await Promise.resolve()
    holder.closeCb?.({ isEnded: false })
    expect(await pDismissed).toEqual({ shown: true, rewarded: false, reason: 'dismissed' })
  })

  it('clears start deadline timer once rewarded/interstitial ad loads or starts so full playback is never aborted', async () => {
    const holder: { closeCb: ((res?: { isEnded?: boolean }) => void) | null } = { closeCb: null }
    const wxBridge = new GameBridge({
      rewardedDeadlineMs: 25,
      env: {
        wx: {
          createRewardedVideoAd: () => ({
            load: async () => {},
            show: async () => {},
            onClose: (cb) => {
              holder.closeCb = cb
            },
          }),
        },
      },
    })

    const pWatch = wxBridge.showRewardedVideo('adunit-long-playback')
    // Wait longer than rewardedDeadlineMs (25ms) to simulate 15-30s video playback after load()
    await new Promise((r) => setTimeout(r, 60))
    holder.closeCb?.({ isEnded: true })
    expect(await pWatch).toEqual({ shown: true, rewarded: true, reason: undefined })

    // CrazyGames midgame clears deadline on adStarted
    const cgBridge = new GameBridge({
      interstitialDeadlineMs: 25,
      env: {
        CrazyGames: {
          SDK: {
            ad: {
              requestAd: (_type, cbs) => {
                cbs?.adStarted?.()
                setTimeout(() => cbs?.adFinished?.(), 60)
              },
            },
          },
        },
      },
    })
    expect(await cgBridge.showInterstitial('level_done')).toEqual({ shown: true, rewarded: false })
  })
})

describe('Single-provider ad generator & auditAdsConfig', () => {
  it('generates zero ad scripts on kids/school, GPC, and QA traffic', () => {
    expect(
      generateAdSnippet({ adProvider: 'adsense', isKidsOrSchoolPage: true }).enabled,
    ).toBe(false)
    expect(generateAdSnippet({ adProvider: 'h5_ads', gpcEnabled: true }).enabled).toBe(false)
    expect(generateAdSnippet({ adProvider: 'adsense', isQaTraffic: true }).enabled).toBe(false)

    const h5 = generateAdSnippet({ adProvider: 'h5_ads', publisherId: 'ca-pub-1234567890' })
    expect(h5.enabled).toBe(true)
    expect(h5.headHtml).toContain('data-ad-frequency-hint="180s"')
    expect(h5.requiresAdsTxt).toBe(true)
  })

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
