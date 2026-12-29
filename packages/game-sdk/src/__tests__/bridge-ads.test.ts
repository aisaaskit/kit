import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PORTAL_IFRAME_CHANNEL,
  createPortalIframeClient,
  createPortalIframeHost,
  detectRuntimeHost,
  GameBridge,
  generateAdSnippet,
  type PortalMessageEventLike,
  type PortalWindowLike,
} from '../index.js'

describe('GameBridge runtime host detection, storage, audio & adBreak state machine', () => {
  it('auto-detects host in strict priority order tt -> xhs -> wx -> playgama -> poki -> cg -> gd -> web -> headless', () => {
    const mini = { getSystemInfoSync: () => ({}) }
    const pg = { initialize: () => {} }
    const poki = { init: () => {} }
    const cg = { SDK: { ad: { requestAd: () => {} } } }
    const gd = { showAd: () => {} }

    expect(detectRuntimeHost({ tt: mini, xhs: mini, wx: mini, bridge: pg, window: {} })).toBe('tt')
    expect(detectRuntimeHost({ xhs: mini, wx: mini, bridge: pg, window: {} })).toBe('xhs')
    expect(detectRuntimeHost({ wx: mini, bridge: pg, window: {} })).toBe('wx')
    expect(detectRuntimeHost({ bridge: pg, PokiSDK: poki, CrazyGames: cg, gdsdk: gd, window: {} })).toBe('playgama')
    expect(detectRuntimeHost({ PokiSDK: poki, CrazyGames: cg, gdsdk: gd, window: {} })).toBe('poki')
    expect(detectRuntimeHost({ window: { PokiSDK: poki }, CrazyGames: cg })).toBe('poki')
    expect(detectRuntimeHost({ CrazyGames: cg, gdsdk: gd, window: {} })).toBe('cg')
    expect(detectRuntimeHost({ gdsdk: gd, window: {} })).toBe('gd')
    expect(detectRuntimeHost({ window: {} })).toBe('web')
    expect(detectRuntimeHost({})).toBe('headless')
  })

  it('P1-4: rejects DOM Clobbering (<div id="wx|bridge|PokiSDK|gdsdk">) and WeChat Official Account H5 JSSDK', () => {
    const domDiv = { nodeType: 1, tagName: 'DIV' } as unknown
    const htmlCollection = {
      length: 2,
      item: () => domDiv,
      namedItem: () => domDiv,
    } as unknown
    const wechatH5Jssdk = {
      config: () => {},
      ready: () => {},
      checkJsApi: () => {},
      updateAppMessageShareData: () => {},
      onMenuShareTimeline: () => {},
    } as unknown

    // DOM-clobbered globals fall through cleanly to 'web'
    expect(
      detectRuntimeHost({
        tt: domDiv as never,
        xhs: htmlCollection as never,
        wx: domDiv as never,
        bridge: domDiv as never,
        PlaygamaBridge: domDiv as never,
        PokiSDK: domDiv as never,
        CrazyGames: domDiv as never,
        gdsdk: domDiv as never,
        window: {},
      }),
    ).toBe('web')

    // Empty placeholder objects do NOT masquerade as SDK runtimes
    expect(
      detectRuntimeHost({
        tt: {},
        xhs: {},
        wx: {},
        bridge: {},
        PokiSDK: {},
        CrazyGames: {},
        gdsdk: {},
        window: {},
      }),
    ).toBe('web')

    // WeChat H5 JSSDK inside WeChat browser webview MUST be detected as 'web', never 'wx' mini-game
    expect(
      detectRuntimeHost({
        wx: wechatH5Jssdk as never,
        window: {},
      }),
    ).toBe('web')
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
      'gameplayStart',
      'gameplayStop',
      'rewardedBreak',
      'gameplayStart',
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

  it('grants rewarded video reward only when isEnded === true (or legacy undefined) and caches RewardedVideoAd per adUnitId', async () => {
    let createCalls = 0
    const holder: { closeCb: ((res?: { isEnded?: boolean }) => void) | null } = { closeCb: null }
    const bridge = new GameBridge({
      env: {
        wx: {
          createRewardedVideoAd: () => {
            createCalls++
            return {
              load: async () => {},
              show: async () => {},
              onClose: (cb) => {
                holder.closeCb = cb
              },
              offClose: () => {},
            }
          },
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

    // Malformed object without explicit isEnded: true MUST NOT grant reward
    const pMissingFlag = bridge.showRewardedVideo('adunit-revive')
    await Promise.resolve()
    holder.closeCb?.({})
    expect(await pMissingFlag).toEqual({ shown: true, rewarded: false, reason: 'dismissed' })

    // Same adUnitId reuses the cached RewardedVideoAd instance
    expect(createCalls).toBe(1)

    // Different adUnitId allocates a separate cached instance
    const pSecondUnit = bridge.showRewardedVideo('adunit-double-coins')
    await Promise.resolve()
    holder.closeCb?.(undefined)
    expect(await pSecondUnit).toEqual({ shown: true, rewarded: true, reason: undefined })
    expect(createCalls).toBe(2)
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

describe('Single-provider ad snippet generator', () => {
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

  it('escapes publisherId and slotId HTML attributes against XSS injection', () => {
    const snippet = generateAdSnippet({
      adProvider: 'adsense',
      publisherId: 'ca-pub-1"><script>alert(1)</script>',
      slotId: '99" onload="evil()',
    })
    expect(snippet.headHtml).not.toContain('<script>alert(1)')
    expect(snippet.headHtml).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(snippet.slotHtml).not.toContain('" onload="')
    expect(snippet.slotHtml).toContain('data-ad-slot="99&quot; onload=&quot;evil()"')
  })
})

describe('P1-06: Ad hang recovery, completion timeout, state restoration, and at-most-once safe rewarding', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('recovers from CrazyGames midgame ad hang after adStarted via completionTimeoutMs, restores audio/pause, and allows subsequent ad requests', async () => {
    vi.useFakeTimers()
    let callCount = 0
    let savedFirstFinished: (() => void) | undefined
    let suspendCalls = 0
    let resumeCalls = 0
    let paused = false

    const bridge = new GameBridge({
      interstitialThrottleMs: 0,
      interstitialDeadlineMs: 100,
      completionTimeoutMs: 500,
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
        },
        CrazyGames: {
          SDK: {
            ad: {
              requestAd: (_type, cbs) => {
                callCount++
                if (callCount === 1) {
                  cbs?.adStarted?.()
                  savedFirstFinished = cbs?.adFinished
                  // Hung SDK: never invokes adFinished or adError before timeout!
                  return
                }
                cbs?.adStarted?.()
                setTimeout(() => cbs?.adFinished?.(), 150)
              },
            },
          },
        },
      },
    })

    bridge.getAudioContext()
    bridge.bindLifecycle({
      onPause: () => {
        paused = true
      },
      onResume: () => {
        paused = false
      },
    })

    const firstPromise = bridge.showInterstitial('level_1')
    expect(bridge.isAdInFlight()).toBe(true)
    expect(bridge.isAudioMuted()).toBe(true)
    expect(paused).toBe(true)

    // Still in-flight after start deadline (100ms) because adStarted cleared start timer
    await vi.advanceTimersByTimeAsync(200)
    expect(bridge.isAdInFlight()).toBe(true)
    expect(await bridge.showInterstitial('during_playback')).toEqual({
      shown: false,
      rewarded: false,
      reason: 'in_flight',
    })

    // Reaching completionTimeoutMs (500ms total since adStarted) MUST recover cleanly!
    await vi.advanceTimersByTimeAsync(300)
    const firstResult = await firstPromise
    expect(firstResult).toEqual({
      shown: false,
      rewarded: false,
      reason: 'completion_timeout',
    })
    expect(bridge.isAdInFlight()).toBe(false)
    expect(bridge.isAudioMuted()).toBe(false)
    expect(paused).toBe(false)
    expect(suspendCalls).toBeGreaterThanOrEqual(1)
    expect(resumeCalls).toBeGreaterThanOrEqual(1)

    // Late callback from hung 1st ad is a strict no-op
    savedFirstFinished?.()
    expect(bridge.isAdInFlight()).toBe(false)

    // 2nd ad request MUST succeed instead of returning in_flight!
    const secondPromise = bridge.showInterstitial('level_2')
    await vi.advanceTimersByTimeAsync(150)
    expect(await secondPromise).toEqual({ shown: true, rewarded: false })
    expect(bridge.isAdInFlight()).toBe(false)
    expect(paused).toBe(false)
    expect(bridge.isAudioMuted()).toBe(false)
  })

  it('grants rewarded video reward AT MOST ONCE on verified completion and NEVER on late/duplicate callbacks after timeout', async () => {
    vi.useFakeTimers()
    let rewardCount = 0
    let bridgeRewardCount = 0
    let callIdx = 0
    let lateFinish1: (() => void) | undefined
    let duplicateFinish2: (() => void) | undefined

    const bridge = new GameBridge({
      rewardedDeadlineMs: 100,
      completionTimeoutMs: 400,
      onRewardGranted: () => {
        bridgeRewardCount++
      },
      env: {
        CrazyGames: {
          SDK: {
            ad: {
              requestAd: (_type, cbs) => {
                callIdx++
                if (callIdx === 1) {
                  // Hung after adStarted -> times out at 400ms; late callback fires afterward
                  cbs?.adStarted?.()
                  lateFinish1 = cbs?.adFinished
                  return
                }
                // 2nd call completes normally before timeout, then fires duplicate adFinished!
                cbs?.adStarted?.()
                duplicateFinish2 = cbs?.adFinished
                setTimeout(() => {
                  cbs?.adFinished?.()
                  cbs?.adFinished?.()
                }, 100)
              },
            },
          },
        },
      },
    })

    // 1. Hung rewarded ad times out -> 0 rewards
    const p1 = bridge.showRewardedVideo('revive_1', {
      onReward: () => {
        rewardCount++
      },
    })
    await vi.advanceTimersByTimeAsync(400)
    expect(await p1).toEqual({ shown: false, rewarded: false, reason: 'completion_timeout' })
    expect(rewardCount).toBe(0)
    expect(bridgeRewardCount).toBe(0)

    // Late callback after timeout MUST NOT grant reward!
    lateFinish1?.()
    expect(rewardCount).toBe(0)
    expect(bridgeRewardCount).toBe(0)

    // 2. Subsequent verified rewarded ad with duplicate callbacks -> granted STRICTLY ONCE!
    const p2 = bridge.showRewardedVideo('revive_2', {
      onReward: () => {
        rewardCount++
      },
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(await p2).toEqual({ shown: true, rewarded: true })
    duplicateFinish2?.()
    expect(rewardCount).toBe(1)
    expect(bridgeRewardCount).toBe(1)
  })

  it('handles start timeout, explicit failure, AbortSignal cancellation, and unmount uniformly across MiniGame, Poki, and H5 adBreak', async () => {
    vi.useFakeTimers()

    // A. MiniGame rewarded: hangs after load()+show(), recovers at completionTimeoutMs, detaches close listener, late close grants 0 rewards
    let offCloseCalled = 0
    let miniCloseCb: ((res?: { isEnded?: boolean }) => void) | null = null
    let miniRewards = 0
    const miniBridge = new GameBridge({
      rewardedDeadlineMs: 50,
      completionTimeoutMs: 300,
      env: {
        wx: {
          createRewardedVideoAd: () => ({
            load: async () => {},
            show: async () => {},
            onClose: (cb) => {
              miniCloseCb = cb
            },
            offClose: () => {
              offCloseCalled++
            },
          }),
        },
      },
    })

    const miniHang = miniBridge.showRewardedVideo('wx-unit', {
      onReward: () => {
        miniRewards++
      },
    })
    await vi.advanceTimersByTimeAsync(300)
    expect(await miniHang).toEqual({ shown: false, rewarded: false, reason: 'completion_timeout' })
    expect(offCloseCalled).toBe(1)
    expect(miniBridge.isAdInFlight()).toBe(false)
    // Late close after timeout MUST NOT reward
    miniCloseCb?.({ isEnded: true })
    expect(miniRewards).toBe(0)

    // B. AbortSignal cancellation mid-ad clears in_flight and ignores late adViewed
    let h5AdViewed: (() => void) | undefined
    let h5Rewards = 0
    let h5Paused = false
    const h5Bridge = new GameBridge({
      rewardedDeadlineMs: 100,
      completionTimeoutMs: 1000,
      env: {
        window: {},
        adBreak: (cfg) => {
          cfg.beforeReward?.(() => {
            cfg.beforeAd?.()
          })
          h5AdViewed = cfg.adViewed
        },
      },
    })
    h5Bridge.bindLifecycle({
      onPause: () => {
        h5Paused = true
      },
      onResume: () => {
        h5Paused = false
      },
    })
    const ac = new AbortController()
    const cancelPromise = h5Bridge.showRewardedVideo('h5-cancel', {
      signal: ac.signal,
      onReward: () => {
        h5Rewards++
      },
    })
    expect(h5Paused).toBe(true)
    ac.abort()
    expect(await cancelPromise).toEqual({ shown: false, rewarded: false, reason: 'cancelled' })
    expect(h5Bridge.isAdInFlight()).toBe(false)
    expect(h5Paused).toBe(false)
    h5AdViewed?.()
    expect(h5Rewards).toBe(0)

    // C. Adapter unmount() while Poki rewardedBreak is hung settles cleanly, restores audio/pause, ignores late resolution, and lets future ad succeed
    let resolveHungPoki: ((ok: boolean) => void) | undefined
    let pokiCall = 0
    let pokiRewards = 0
    let pokiPaused = false
    const pokiBridge = new GameBridge({
      rewardedDeadlineMs: 100,
      completionTimeoutMs: 5000,
      env: {
        PokiSDK: {
          rewardedBreak: (onStart) => {
            pokiCall++
            onStart?.()
            if (pokiCall === 1) {
              return new Promise<boolean>((resolve) => {
                resolveHungPoki = resolve
              })
            }
            return Promise.resolve(true)
          },
        },
      },
    })
    pokiBridge.bindLifecycle({
      onPause: () => {
        pokiPaused = true
      },
      onResume: () => {
        pokiPaused = false
      },
    })
    const unmountPromise = pokiBridge.showRewardedVideo('poki-unmount', {
      onReward: () => {
        pokiRewards++
      },
    })
    expect(pokiBridge.isAdInFlight()).toBe(true)
    expect(pokiPaused).toBe(true)

    pokiBridge.unmount()
    expect(await unmountPromise).toEqual({ shown: false, rewarded: false, reason: 'unmounted' })
    expect(pokiBridge.isAdInFlight()).toBe(false)
    expect(pokiBridge.isAudioMuted()).toBe(false)
    expect(pokiPaused).toBe(false)

    // Late resolution after unmount grants 0 rewards
    resolveHungPoki?.(true)
    await Promise.resolve()
    expect(pokiRewards).toBe(0)

    // Subsequent ad succeeds cleanly
    const afterUnmount = await pokiBridge.showRewardedVideo('poki-after', {
      onReward: () => {
        pokiRewards++
      },
    })
    expect(afterUnmount).toEqual({ shown: true, rewarded: true })
    expect(pokiRewards).toBe(1)

    // D. Failure path (adError) recovers cleanly & grants 0 rewards
    const failBridge = new GameBridge({
      env: {
        CrazyGames: {
          SDK: {
            ad: {
              requestAd: (_type, cbs) => {
                cbs?.adStarted?.()
                cbs?.adError?.(new Error('no_fill'))
              },
            },
          },
        },
      },
    })
    let failRewards = 0
    expect(
      await failBridge.showRewardedVideo('cg-err', {
        onReward: () => {
          failRewards++
        },
      }),
    ).toEqual({ shown: false, rewarded: false, reason: 'sdk_error' })
    expect(failRewards).toBe(0)
    expect(failBridge.isAdInFlight()).toBe(false)
  })

  it('preserves pre-existing userMuted and focus-hidden pause state when an ad recovers from timeout', async () => {
    vi.useFakeTimers()
    let hideHandler: (() => void) | undefined
    let showHandler: (() => void) | undefined
    let resumeAudioCalls = 0
    let onResumeCalls = 0

    const bridge = new GameBridge({
      rewardedDeadlineMs: 50,
      completionTimeoutMs: 200,
      env: {
        wx: {
          createWebAudioContext: () => ({
            state: 'running',
            suspend: () => {},
            resume: () => {
              resumeAudioCalls++
            },
          }),
          onHide: (cb) => {
            hideHandler = cb
          },
          onShow: (cb) => {
            showHandler = cb
          },
          createRewardedVideoAd: () => ({
            load: async () => {},
            show: async () => {},
            onClose: () => {},
          }),
        },
      },
    })

    bridge.getAudioContext()
    bridge.setUserMuted(true)
    bridge.bindLifecycle({
      onPause: () => {},
      onResume: () => {
        onResumeCalls++
      },
    })

    // Page goes hidden BEFORE ad completes/times out
    hideHandler?.()
    const p = bridge.showRewardedVideo('wx-muted-hidden')
    await vi.advanceTimersByTimeAsync(200)
    expect(await p).toEqual({ shown: false, rewarded: false, reason: 'completion_timeout' })

    // Still user-muted AND focus-hidden -> MUST NOT unmute audio or resume game prematurely!
    expect(bridge.isAudioMuted()).toBe(true)
    expect(resumeAudioCalls).toBe(0)
    expect(onResumeCalls).toBe(0)

    // When focus returns, game resumes while audio remains user-muted
    showHandler?.()
    expect(onResumeCalls).toBe(1)
    expect(bridge.isAudioMuted()).toBe(true)
    expect(resumeAudioCalls).toBe(0)

    // Unmuting user restores audio
    bridge.setUserMuted(false)
    expect(bridge.isAudioMuted()).toBe(false)
    expect(resumeAudioCalls).toBe(1)
  })

  it('P0-5: Playgama and GameDistribution 15-30s ads switch to 45s completionTimer and grant rewards instead of dying at 4s start deadline', async () => {
    vi.useFakeTimers()

    // 1. Playgama Promise-based showRewarded & showInterstitial (25s playback > 4s start deadline)
    let pgRewards = 0
    const pgPromiseBridge = new GameBridge({
      interstitialThrottleMs: 0,
      env: {
        bridge: {
          advertisement: {
            showInterstitial: () =>
              new Promise<void>((resolve) => {
                setTimeout(() => resolve(), 20_000)
              }),
            showRewarded: () =>
              new Promise<boolean>((resolve) => {
                setTimeout(() => resolve(true), 25_000)
              }),
          },
        },
      },
    })

    const pgInterPromise = pgPromiseBridge.showInterstitial('pg_inter')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await pgInterPromise).toEqual({ shown: true, rewarded: false })

    const pgRewPromise = pgPromiseBridge.showRewardedVideo('pg_revive', {
      onReward: () => {
        pgRewards++
      },
    })
    await vi.advanceTimersByTimeAsync(25_000)
    expect(await pgRewPromise).toEqual({ shown: true, rewarded: true })
    expect(pgRewards).toBe(1)

    // 2. Playgama event-driven ('advertisement_state_changed' / 'rewarded_state_changed') 25s playback
    const listeners = new Map<string, Set<(state: string) => void>>()
    const emitPg = (evt: string, state: string) => {
      for (const cb of listeners.get(evt) ?? []) cb(state)
    }
    let pgEventRewards = 0
    const pgEventBridge = new GameBridge({
      env: {
        bridge: {
          advertisement: {
            on: (evt, cb) => {
              if (!listeners.has(evt)) listeners.set(evt, new Set())
              listeners.get(evt)!.add(cb)
            },
            off: (evt, cb) => {
              listeners.get(evt)?.delete(cb)
            },
            showRewarded: () => {
              setTimeout(() => emitPg('advertisement_state_changed', 'opened'), 500)
              setTimeout(() => emitPg('rewarded_state_changed', 'rewarded'), 22_000)
              setTimeout(() => emitPg('rewarded_state_changed', 'closed'), 23_000)
            },
          },
        },
      },
    })

    const pgEvtPromise = pgEventBridge.showRewardedVideo('pg_evt_revive', {
      onReward: () => {
        pgEventRewards++
      },
    })
    await vi.advanceTimersByTimeAsync(23_000)
    expect(await pgEvtPromise).toEqual({ shown: true, rewarded: true })
    expect(pgEventRewards).toBe(1)

    // 3. GameDistribution gdsdk.showAd('interstitial') & gdsdk.showAd('rewarded') 22s playback
    let gdRewards = 0
    const gdBridge = new GameBridge({
      interstitialThrottleMs: 0,
      env: {
        gdsdk: {
          showAd: () =>
            new Promise<void>((resolve) => {
              setTimeout(() => resolve(), 22_000)
            }),
        },
      },
    })

    const gdInter = gdBridge.showInterstitial('gd_inter')
    await vi.advanceTimersByTimeAsync(22_000)
    expect(await gdInter).toEqual({ shown: true, rewarded: false })

    const gdRew = gdBridge.showRewardedVideo('gd_revive', {
      onReward: () => {
        gdRewards++
      },
    })
    await vi.advanceTimersByTimeAsync(22_000)
    expect(await gdRew).toEqual({ shown: true, rewarded: true })
    expect(gdRewards).toBe(1)
  })

  it('supports mini-game createInterstitialAd and preserves empty string "" in mini-game getStorageItem', async () => {
    const store = new Map<string, unknown>([
      ['empty_val', ''],
      ['non_empty', 'level-5'],
    ])
    let interCloseCb: (() => void) | undefined
    let interCreates = 0

    const bridge = new GameBridge({
      interstitialThrottleMs: 0,
      env: {
        wx: {
          getStorageSync: (k) => (store.has(k) ? store.get(k) : undefined),
          setStorageSync: (k, v) => {
            store.set(k, v)
          },
          createInterstitialAd: () => {
            interCreates++
            return {
              load: async () => {},
              show: async () => {},
              onClose: (cb) => {
                interCloseCb = cb
              },
              offClose: () => {},
            }
          },
        },
      },
    })

    expect(await bridge.getStorageItem('empty_val')).toBe('')
    expect(await bridge.getStorageItem('non_empty')).toBe('level-5')
    expect(await bridge.getStorageItem('missing_key')).toBeNull()

    const pInter = bridge.showInterstitial('wx_interstitial_1')
    await Promise.resolve()
    interCloseCb?.()
    expect(await pInter).toEqual({ shown: true, rewarded: false })
    expect(interCreates).toBe(1)
  })
})

describe('Secure H5 portal parent <-> child <iframe> postMessage bridge', () => {
  function createMockPortalBus() {
    const hostListeners = new Set<(event: PortalMessageEventLike) => void>()
    const childListeners = new Set<(event: PortalMessageEventLike) => void>()
    const childOutboundCalls: Array<{ message: unknown; targetOrigin: string }> = []
    const hostOutboundCalls: Array<{ message: unknown; targetOrigin: string }> = []

    const hostWin: PortalWindowLike & { postMessage: (msg: unknown, origin: string) => void } = {
      addEventListener: (_t, cb) => hostListeners.add(cb),
      removeEventListener: (_t, cb) => hostListeners.delete(cb),
      postMessage: (message, targetOrigin) => {
        childOutboundCalls.push({ message, targetOrigin })
      },
    }

    const childWin: PortalWindowLike & { postMessage: (msg: unknown, origin: string) => void } = {
      parent: hostWin,
      addEventListener: (_t, cb) => childListeners.add(cb),
      removeEventListener: (_t, cb) => childListeners.delete(cb),
      postMessage: (message, targetOrigin) => {
        hostOutboundCalls.push({ message, targetOrigin })
      },
    }

    return {
      hostWin,
      childWin,
      childOutboundCalls,
      hostOutboundCalls,
      deliverToHost: (event: PortalMessageEventLike) => {
        for (const cb of hostListeners) cb(event)
      },
      deliverToChild: (event: PortalMessageEventLike) => {
        for (const cb of childListeners) cb(event)
      },
    }
  }

  it('rejects wildcard "*" targetOrigin and empty/wildcard allowedOrigins', () => {
    expect(() => createPortalIframeClient({ targetOrigin: '*' })).toThrow()
    expect(() => createPortalIframeClient({ targetOrigin: '' })).toThrow()
    expect(() =>
      createPortalIframeHost({
        iframe: { contentWindow: null },
        allowedOrigins: ['*'],
      }),
    ).toThrow()
    expect(() =>
      createPortalIframeHost({
        iframe: { contentWindow: null },
        allowedOrigins: [],
      }),
    ).toThrow()
  })

  it('bridges ready/gameplay/score/request_ad and pause/mute with strict origin & source verification', async () => {
    const bus = createMockPortalBus()
    const portalOrigin = 'https://arcade.example.com'
    const gameOrigin = 'https://games-cdn.example.com'
    const hostEvents: string[] = []
    const childStates: string[] = []

    const host = createPortalIframeHost({
      iframe: { contentWindow: bus.childWin },
      allowedOrigins: [gameOrigin],
      window: bus.hostWin,
      onReady: (info) => hostEvents.push(`ready:${info.slug}@${info.version}`),
      onGameplayStart: () => hostEvents.push('gameplay_start'),
      onGameplayStop: () => hostEvents.push('gameplay_stop'),
      onScore: (info) => hostEvents.push(`score:${info.score}:${info.moves}`),
      onRequestAd: async (req) => {
        hostEvents.push(`ad:${req.adType}:${req.placement}`)
        return { shown: true, rewarded: req.adType === 'rewarded' }
      },
    })

    const client = createPortalIframeClient({
      targetOrigin: portalOrigin,
      slug: 'rune-blocks',
      version: '1.1.0',
      window: bus.childWin,
      parentWindow: bus.hostWin,
      onPauseChange: (p) => childStates.push(`paused:${p}`),
      onMuteChange: (m) => childStates.push(`muted:${m}`),
    })

    // 1. Spoofed origin or wrong event.source MUST be silently ignored by host
    bus.deliverToHost({
      origin: 'https://evil.example.org',
      source: bus.childWin,
      data: { channel: PORTAL_IFRAME_CHANNEL, type: 'score', score: 999999 },
    })
    bus.deliverToHost({
      origin: gameOrigin,
      source: {}, // wrong window reference!
      data: { channel: PORTAL_IFRAME_CHANNEL, type: 'score', score: 888888 },
    })
    expect(hostEvents).toEqual([])

    // 2. Verified child -> host events
    expect(client.notifyReady()).toBe(true)
    expect(client.notifyGameplayStart()).toBe(true)
    expect(client.reportScore(420, 18)).toBe(true)
    expect(client.notifyGameplayStop()).toBe(true)

    for (const call of bus.childOutboundCalls) {
      expect(call.targetOrigin).toBe(portalOrigin)
      bus.deliverToHost({
        origin: gameOrigin,
        source: bus.childWin,
        data: call.message,
      })
    }
    bus.childOutboundCalls.length = 0

    expect(hostEvents).toEqual([
      'ready:rune-blocks@1.1.0',
      'gameplay_start',
      'score:420:18',
      'gameplay_stop',
    ])

    // 3. Verified host -> child pause/mute commands (never '*')
    expect(host.setPaused(true)).toBe(true)
    expect(host.setMuted(true)).toBe(true)
    // Spoofed origin to child MUST be ignored
    bus.deliverToChild({
      origin: 'https://evil.example.org',
      source: bus.hostWin,
      data: { channel: PORTAL_IFRAME_CHANNEL, type: 'set_paused', paused: false },
    })
    for (const call of bus.hostOutboundCalls) {
      expect(call.targetOrigin).toBe(gameOrigin)
      bus.deliverToChild({
        origin: portalOrigin,
        source: bus.hostWin,
        data: call.message,
      })
    }
    bus.hostOutboundCalls.length = 0
    expect(childStates).toEqual(['paused:true', 'muted:true'])

    // 4. Child requestAd roundtrip over postMessage
    const adPromise = client.requestAd('rewarded', { placement: 'revive' })
    expect(bus.childOutboundCalls).toHaveLength(1)
    bus.deliverToHost({
      origin: gameOrigin,
      source: bus.childWin,
      data: bus.childOutboundCalls[0]!.message,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(bus.hostOutboundCalls).toHaveLength(1)
    bus.deliverToChild({
      origin: portalOrigin,
      source: bus.hostWin,
      data: bus.hostOutboundCalls[0]!.message,
    })
    expect(await adPromise).toEqual({ shown: true, rewarded: true })

    client.dispose()
    host.dispose()
  })
})
