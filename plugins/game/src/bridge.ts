import type { RuntimeHost } from './types.js'

export interface SafeAreaInsets {
  top: number
  bottom: number
  left: number
  right: number
}

export interface SharePayload {
  title: string
  query?: string
  imageUrl?: string
}

export interface AdResult {
  shown: boolean
  rewarded: boolean
  reason?: string
}

export interface LifecycleHandlers {
  onPause?: () => void
  onResume?: () => void
}

export interface MiniGameSdkLike {
  getStorageSync?(key: string): unknown
  setStorageSync?(key: string, value: string): void
  removeStorageSync?(key: string): void
  createWebAudioContext?(): AudioContextLike
  showShareMenu?(opts?: { withShareTicket?: boolean; menus?: string[] }): void
  onShareAppMessage?(cb: () => SharePayload): void
  onShareTimeline?(cb: () => SharePayload): void
  onShow?(cb: () => void): void
  offShow?(cb: () => void): void
  onHide?(cb: () => void): void
  offHide?(cb: () => void): void
  getMenuButtonBoundingClientRect?(): { top: number; bottom: number; left: number; right: number }
  getWindowInfo?(): {
    safeArea?: { top: number; bottom: number; left: number; right: number }
    windowWidth?: number
    windowHeight?: number
  }
  getSystemInfoSync?(): {
    safeArea?: { top: number; bottom: number; left: number; right: number }
    windowWidth?: number
    windowHeight?: number
  }
  createRewardedVideoAd?(opts: { adUnitId: string }): {
    load(): Promise<void>
    show(): Promise<void>
    onClose(cb: (res?: { isEnded?: boolean }) => void): void
    offClose?(cb: (res?: { isEnded?: boolean }) => void): void
  }
}

export interface AudioContextLike {
  state?: 'suspended' | 'running' | 'closed'
  suspend?(): Promise<void> | void
  resume?(): Promise<void> | void
}

export interface PlaygamaBridgeLike {
  storage?: {
    get?(key: string): Promise<string | null> | string | null
    set?(key: string, value: string): Promise<void> | void
    delete?(key: string): Promise<void> | void
  }
  advertisement?: {
    showInterstitial?(): Promise<void> | void
    showRewarded?(): Promise<boolean> | void
  }
  game?: {
    on?(event: 'visibility_state_changed', cb: (state: string) => void): void
    off?(event: 'visibility_state_changed', cb: (state: string) => void): void
  }
}

export interface PokiSdkLike {
  init?(): Promise<void> | void
  gameLoadingFinished?(): void
  gameplayStart?(): void
  gameplayStop?(): void
  commercialBreak?(onStart?: () => void): Promise<void> | void
  rewardedBreak?(onStart?: () => void): Promise<boolean> | boolean
}

export interface CrazyGamesSdkLike {
  ad?: {
    requestAd?(
      type: 'midgame' | 'rewarded',
      callbacks?: {
        adStarted?: () => void
        adFinished?: () => void
        adError?: (err: unknown) => void
      },
    ): void
  }
}

export interface GameDistributionSdkLike {
  showAd?(type?: 'interstitial' | 'rewarded'): Promise<void> | void
}

export interface AdBreakConfig {
  type: 'next' | 'start' | 'pause' | 'browse' | 'reward'
  name: string
  beforeAd?: () => void
  afterAd?: () => void
  beforeReward?: (showAdFn: () => void) => void
  adDismissed?: () => void
  adViewed?: () => void
  adBreakDone?: (placementInfo: { breakStatus?: string }) => void
}

export interface GameBridgeEnv {
  tt?: MiniGameSdkLike
  xhs?: MiniGameSdkLike
  wx?: MiniGameSdkLike
  bridge?: PlaygamaBridgeLike
  PlaygamaBridge?: PlaygamaBridgeLike
  PokiSDK?: PokiSdkLike
  CrazyGames?: { SDK?: CrazyGamesSdkLike }
  gdsdk?: GameDistributionSdkLike
  adBreak?: (config: AdBreakConfig) => void
  window?: {
    PokiSDK?: PokiSdkLike
    localStorage?: {
      getItem(key: string): string | null
      setItem(key: string, value: string): void
      removeItem(key: string): void
    }
    AudioContext?: new () => AudioContextLike
    webkitAudioContext?: new () => AudioContextLike
    addEventListener?(event: string, cb: () => void): void
    removeEventListener?(event: string, cb: () => void): void
  }
  document?: {
    hidden?: boolean
    visibilityState?: string
    addEventListener?(event: string, cb: () => void): void
    removeEventListener?(event: string, cb: () => void): void
  }
  localStorage?: {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
  }
}

export interface GameBridgeOptions {
  env?: GameBridgeEnv
  now?: () => number
  interstitialThrottleMs?: number
  interstitialDeadlineMs?: number
  rewardedDeadlineMs?: number
}

export const DEFAULT_INTERSTITIAL_THROTTLE_MS = 180_000
export const DEFAULT_AD_START_DEADLINE_MS = 4_000

/**
 * Runtime host auto-detection in strict priority order:
 * tt -> xhs -> wx -> playgama -> poki -> cg -> gd -> web -> headless
 */
export function detectRuntimeHost(
  env: GameBridgeEnv = globalThis as unknown as GameBridgeEnv,
): RuntimeHost {
  if (env.tt && typeof env.tt === 'object') return 'tt'
  if (env.xhs && typeof env.xhs === 'object') return 'xhs'
  if (env.wx && typeof env.wx === 'object') return 'wx'
  if (
    (env.bridge && typeof env.bridge === 'object') ||
    (env.PlaygamaBridge && typeof env.PlaygamaBridge === 'object')
  ) {
    return 'playgama'
  }
  if (
    (env.PokiSDK && typeof env.PokiSDK === 'object') ||
    (env.window?.PokiSDK && typeof env.window.PokiSDK === 'object')
  ) {
    return 'poki'
  }
  if (env.CrazyGames && typeof env.CrazyGames === 'object') return 'cg'
  if (env.gdsdk && typeof env.gdsdk === 'object') return 'gd'
  if (env.window && typeof env.window === 'object') return 'web'
  return 'headless'
}

export class GameBridge {
  readonly host: RuntimeHost
  private readonly env: GameBridgeEnv
  private readonly miniSdk: MiniGameSdkLike | null
  private readonly playgama: PlaygamaBridgeLike | null
  private readonly poki: PokiSdkLike | null
  private readonly now: () => number
  private readonly interstitialThrottleMs: number
  private readonly interstitialDeadlineMs: number
  private readonly rewardedDeadlineMs: number
  private readonly memory = new Map<string, string>()

  private audioCtx: AudioContextLike | null = null
  private userMuted = false
  private audioMutedByFocus = false
  private lastInterstitialAt: number | null = null
  private adInFlight = false
  private pokiInitialized = false
  private gameplayActive = false

  constructor(options: GameBridgeOptions = {}) {
    this.env = options.env ?? (globalThis as unknown as GameBridgeEnv)
    this.now = options.now ?? (() => Date.now())
    this.interstitialThrottleMs =
      options.interstitialThrottleMs ?? DEFAULT_INTERSTITIAL_THROTTLE_MS
    this.interstitialDeadlineMs =
      options.interstitialDeadlineMs ?? DEFAULT_AD_START_DEADLINE_MS
    this.rewardedDeadlineMs = options.rewardedDeadlineMs ?? DEFAULT_AD_START_DEADLINE_MS
    this.host = detectRuntimeHost(this.env)

    this.miniSdk =
      this.host === 'tt'
        ? (this.env.tt ?? null)
        : this.host === 'xhs'
          ? (this.env.xhs ?? null)
          : this.host === 'wx'
            ? (this.env.wx ?? null)
            : null

    this.playgama =
      this.host === 'playgama' ? (this.env.bridge ?? this.env.PlaygamaBridge ?? null) : null

    this.poki =
      this.host === 'poki' ? (this.env.PokiSDK ?? this.env.window?.PokiSDK ?? null) : null
  }

  // --- PokiSDK & Overseas Portal Lifecycle Hooks ---

  async init(): Promise<boolean> {
    if (this.pokiInitialized) return true
    if (this.poki?.init) {
      try {
        await this.poki.init()
        this.pokiInitialized = true
        return true
      } catch {
        // Poki QA requires games to continue gracefully even when an adblocker rejects PokiSDK.init()
        this.pokiInitialized = true
        return false
      }
    }
    this.pokiInitialized = true
    return true
  }

  gameLoadingFinished(): void {
    try {
      this.poki?.gameLoadingFinished?.()
    } catch {
      // ignore portal SDK telemetry errors
    }
  }

  gameplayStart(): void {
    if (this.gameplayActive) return
    this.gameplayActive = true
    try {
      this.poki?.gameplayStart?.()
    } catch {
      // ignore portal SDK telemetry errors
    }
  }

  gameplayStop(): void {
    if (!this.gameplayActive) return
    this.gameplayActive = false
    try {
      this.poki?.gameplayStop?.()
    } catch {
      // ignore portal SDK telemetry errors
    }
  }

  // --- Storage (strictly forbids direct localStorage on Playgama) ---

  async getStorageItem(key: string): Promise<string | null> {
    if (this.miniSdk?.getStorageSync) {
      try {
        const raw = this.miniSdk.getStorageSync(key)
        return typeof raw === 'string' && raw.length > 0 ? raw : null
      } catch {
        return this.memory.get(key) ?? null
      }
    }

    if (this.host === 'playgama') {
      // Playgama Guided Certification forbids direct localStorage access.
      if (this.playgama?.storage?.get) {
        try {
          const val = await this.playgama.storage.get(key)
          return typeof val === 'string' ? val : (this.memory.get(key) ?? null)
        } catch {
          return this.memory.get(key) ?? null
        }
      }
      return this.memory.get(key) ?? null
    }

    const ls = this.env.localStorage ?? this.env.window?.localStorage
    if (ls) {
      try {
        return ls.getItem(key)
      } catch {
        // fall through to memory
      }
    }
    return this.memory.get(key) ?? null
  }

  async setStorageItem(key: string, value: string): Promise<boolean> {
    this.memory.set(key, value)

    if (this.miniSdk?.setStorageSync) {
      try {
        this.miniSdk.setStorageSync(key, value)
        return true
      } catch {
        return false
      }
    }

    if (this.host === 'playgama') {
      // Strictly never touch window.localStorage on Playgama!
      if (this.playgama?.storage?.set) {
        try {
          await this.playgama.storage.set(key, value)
          return true
        } catch {
          return false
        }
      }
      return true
    }

    const ls = this.env.localStorage ?? this.env.window?.localStorage
    if (ls) {
      try {
        ls.setItem(key, value)
        return true
      } catch {
        return false
      }
    }
    return true
  }

  async removeStorageItem(key: string): Promise<void> {
    this.memory.delete(key)
    if (this.miniSdk?.removeStorageSync) {
      try {
        this.miniSdk.removeStorageSync(key)
      } catch {
        // ignore
      }
      return
    }
    if (this.host === 'playgama') {
      if (this.playgama?.storage?.delete) {
        try {
          await this.playgama.storage.delete(key)
        } catch {
          // ignore
        }
      }
      return
    }
    const ls = this.env.localStorage ?? this.env.window?.localStorage
    if (ls) {
      try {
        ls.removeItem(key)
      } catch {
        // ignore
      }
    }
  }

  // --- WebAudio focus mute / resume ---

  getAudioContext(): AudioContextLike | null {
    if (this.audioCtx) return this.audioCtx
    if (this.miniSdk?.createWebAudioContext) {
      this.audioCtx = this.miniSdk.createWebAudioContext()
      return this.audioCtx
    }
    const Ctor = this.env.window?.AudioContext ?? this.env.window?.webkitAudioContext
    if (Ctor) {
      this.audioCtx = new Ctor()
      return this.audioCtx
    }
    return null
  }

  setUserMuted(muted: boolean): void {
    this.userMuted = muted
    if (muted) {
      void this.audioCtx?.suspend?.()
    } else if (!this.audioMutedByFocus) {
      void this.audioCtx?.resume?.()
    }
  }

  isAudioMuted(): boolean {
    return this.userMuted || this.audioMutedByFocus
  }

  private muteForFocusOrAd(): void {
    this.audioMutedByFocus = true
    void this.audioCtx?.suspend?.()
  }

  private unmuteFromFocusOrAd(): void {
    this.audioMutedByFocus = false
    if (!this.userMuted) {
      void this.audioCtx?.resume?.()
    }
  }

  bindLifecycle(handlers: LifecycleHandlers): () => void {
    const handlePause = () => {
      this.muteForFocusOrAd()
      handlers.onPause?.()
    }
    const handleResume = () => {
      this.unmuteFromFocusOrAd()
      handlers.onResume?.()
    }

    if (this.miniSdk?.onHide && this.miniSdk?.onShow) {
      this.miniSdk.onHide(handlePause)
      this.miniSdk.onShow(handleResume)
      return () => {
        this.miniSdk?.offHide?.(handlePause)
        this.miniSdk?.offShow?.(handleResume)
      }
    }

    if (this.playgama?.game?.on) {
      const cb = (state: string) => {
        if (state === 'hidden') handlePause()
        else handleResume()
      }
      this.playgama.game.on('visibility_state_changed', cb)
      return () => {
        this.playgama?.game?.off?.('visibility_state_changed', cb)
      }
    }

    const doc = this.env.document
    const win = this.env.window
    const onVis = () => {
      if (doc?.hidden || doc?.visibilityState === 'hidden') {
        handlePause()
      } else {
        handleResume()
      }
    }

    doc?.addEventListener?.('visibilitychange', onVis)
    win?.addEventListener?.('blur', handlePause)
    win?.addEventListener?.('focus', handleResume)

    return () => {
      doc?.removeEventListener?.('visibilitychange', onVis)
      win?.removeEventListener?.('blur', handlePause)
      win?.removeEventListener?.('focus', handleResume)
    }
  }

  // --- Capsule-aware Safe Area ---

  getSafeAreaInsets(): SafeAreaInsets {
    if (!this.miniSdk) {
      return { top: 0, bottom: 0, left: 0, right: 0 }
    }
    const winInfo =
      this.miniSdk.getWindowInfo?.() ?? this.miniSdk.getSystemInfoSync?.() ?? {}
    const safeArea = winInfo.safeArea
    const winHeight = winInfo.windowHeight ?? 0
    const winWidth = winInfo.windowWidth ?? 0

    let top = safeArea?.top ?? 0
    const bottom = safeArea && winHeight > 0 ? Math.max(0, winHeight - safeArea.bottom) : 0
    const left = safeArea?.left ?? 0
    const right = safeArea && winWidth > 0 ? Math.max(0, winWidth - safeArea.right) : 0

    const menuRect = this.miniSdk.getMenuButtonBoundingClientRect?.()
    if (menuRect && typeof menuRect.bottom === 'number') {
      top = Math.max(top, Math.ceil(menuRect.bottom + 6))
    }

    return { top, bottom, left, right }
  }

  // --- Passive Share ---

  enablePassiveShare(payload: SharePayload): boolean {
    if (!this.miniSdk) return false
    try {
      this.miniSdk.showShareMenu?.({
        withShareTicket: false,
        menus: ['shareAppMessage', 'shareTimeline'],
      })
      this.miniSdk.onShareAppMessage?.(() => ({ ...payload }))
      this.miniSdk.onShareTimeline?.(() => ({ ...payload }))
      return true
    } catch {
      return false
    }
  }

  // --- Interstitial adBreak (180s throttle + start deadline timeout + re-entry lock) ---

  async showInterstitial(placementName = 'level_complete'): Promise<AdResult> {
    if (this.adInFlight) {
      return { shown: false, rewarded: false, reason: 'in_flight' }
    }

    const nowMs = this.now()
    if (
      this.lastInterstitialAt !== null &&
      nowMs - this.lastInterstitialAt < this.interstitialThrottleMs
    ) {
      return { shown: false, rewarded: false, reason: 'throttled' }
    }

    this.adInFlight = true
    this.muteForFocusOrAd()
    try {
      if (this.playgama?.advertisement?.showInterstitial) {
        const res = await this.withDeadline(
          Promise.resolve(this.playgama.advertisement.showInterstitial()).then(() => ({
            shown: true,
            rewarded: false,
          })),
          this.interstitialDeadlineMs,
          'start_deadline_timeout',
        )
        if (res.shown) this.lastInterstitialAt = this.now()
        return res
      }

      if (this.poki?.commercialBreak) {
        const wasPlaying = this.gameplayActive
        if (wasPlaying) this.gameplayStop()
        const commercialBreak = this.poki.commercialBreak
        const res = await new Promise<AdResult>((resolve) => {
          let settled = false
          let started = false
          const finish = (result: AdResult) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(result)
          }
          const timer = setTimeout(() => {
            if (!started) {
              finish({ shown: false, rewarded: false, reason: 'start_deadline_timeout' })
            }
          }, this.interstitialDeadlineMs)

          try {
            Promise.resolve(
              commercialBreak(() => {
                started = true
                clearTimeout(timer)
                this.muteForFocusOrAd()
              }),
            )
              .then(() => finish({ shown: true, rewarded: false }))
              .catch(() => finish({ shown: false, rewarded: false, reason: 'sdk_error' }))
          } catch {
            finish({ shown: false, rewarded: false, reason: 'sdk_error' })
          }
        })
        if (res.shown) this.lastInterstitialAt = this.now()
        return res
      }

      if (this.env.CrazyGames?.SDK?.ad?.requestAd) {
        const requestAd = this.env.CrazyGames.SDK.ad.requestAd
        const res = await new Promise<AdResult>((resolve) => {
          let settled = false
          let started = false
          const finish = (result: AdResult) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(result)
          }

          const timer = setTimeout(() => {
            if (!started) {
              finish({ shown: false, rewarded: false, reason: 'start_deadline_timeout' })
            }
          }, this.interstitialDeadlineMs)

          try {
            requestAd('midgame', {
              adStarted: () => {
                started = true
                clearTimeout(timer)
                this.muteForFocusOrAd()
              },
              adFinished: () => finish({ shown: true, rewarded: false }),
              adError: () => finish({ shown: false, rewarded: false, reason: 'sdk_error' }),
            })
          } catch {
            finish({ shown: false, rewarded: false, reason: 'sdk_error' })
          }
        })
        if (res.shown) this.lastInterstitialAt = this.now()
        return res
      }

      if (this.env.gdsdk?.showAd) {
        const res = await this.withDeadline(
          Promise.resolve(this.env.gdsdk.showAd('interstitial')).then(() => ({
            shown: true,
            rewarded: false,
          })),
          this.interstitialDeadlineMs,
          'start_deadline_timeout',
        )
        if (res.shown) this.lastInterstitialAt = this.now()
        return res
      }

      if (typeof this.env.adBreak === 'function') {
        const adBreakFn = this.env.adBreak
        const res = await new Promise<AdResult>((resolve) => {
          let settled = false
          let started = false
          const finish = (result: AdResult) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(result)
          }

          const timer = setTimeout(() => {
            if (!started) {
              finish({ shown: false, rewarded: false, reason: 'start_deadline_timeout' })
            }
          }, this.interstitialDeadlineMs)

          try {
            adBreakFn({
              type: 'next',
              name: placementName,
              beforeAd: () => {
                started = true
                clearTimeout(timer)
                this.muteForFocusOrAd()
              },
              afterAd: () => {
                this.unmuteFromFocusOrAd()
              },
              adBreakDone: (info) => {
                const viewed = info?.breakStatus === 'viewed' || started
                finish({
                  shown: viewed,
                  rewarded: false,
                  reason: viewed ? undefined : (info?.breakStatus ?? 'not_shown'),
                })
              },
            })
          } catch {
            finish({ shown: false, rewarded: false, reason: 'adbreak_error' })
          }
        })
        if (res.shown) this.lastInterstitialAt = this.now()
        return res
      }

      return { shown: false, rewarded: false, reason: 'no_ad_provider' }
    } finally {
      this.adInFlight = false
      this.unmuteFromFocusOrAd()
    }
  }

  // --- Rewarded Video ---

  async showRewardedVideo(adUnitId: string): Promise<AdResult> {
    if (!adUnitId || adUnitId.trim().length === 0) {
      return { shown: false, rewarded: false, reason: 'missing_ad_unit_id' }
    }
    if (this.adInFlight) {
      return { shown: false, rewarded: false, reason: 'in_flight' }
    }

    this.adInFlight = true
    this.muteForFocusOrAd()
    try {
      if (this.miniSdk?.createRewardedVideoAd) {
        const ad = this.miniSdk.createRewardedVideoAd({ adUnitId })
        return await new Promise<AdResult>((resolve) => {
          let settled = false
          let loaded = false
          const finish = (result: AdResult) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            ad.offClose?.(onClose)
            resolve(result)
          }
          const onClose = (res?: { isEnded?: boolean }) => {
            const rewarded = res === undefined || res.isEnded !== false
            finish({ shown: true, rewarded, reason: rewarded ? undefined : 'dismissed' })
          }
          const timer = setTimeout(() => {
            if (!loaded) {
              finish({ shown: false, rewarded: false, reason: 'start_deadline_timeout' })
            }
          }, this.rewardedDeadlineMs)

          ad.onClose(onClose)
          ad.load()
            .then(() => {
              loaded = true
              clearTimeout(timer)
              if (settled) return
              return ad.show()
            })
            .catch(() => {
              finish({ shown: false, rewarded: false, reason: 'load_or_show_failed' })
            })
        })
      }

      if (this.playgama?.advertisement?.showRewarded) {
        return await this.withDeadline(
          Promise.resolve(this.playgama.advertisement.showRewarded()).then((ok) => ({
            shown: true,
            rewarded: ok !== false,
          })),
          this.rewardedDeadlineMs,
          'start_deadline_timeout',
        )
      }

      if (this.poki?.rewardedBreak) {
        const wasPlaying = this.gameplayActive
        if (wasPlaying) this.gameplayStop()
        const rewardedBreak = this.poki.rewardedBreak
        return await new Promise<AdResult>((resolve) => {
          let settled = false
          let started = false
          const finish = (result: AdResult) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(result)
          }
          const timer = setTimeout(() => {
            if (!started) {
              finish({ shown: false, rewarded: false, reason: 'start_deadline_timeout' })
            }
          }, this.rewardedDeadlineMs)

          try {
            Promise.resolve(
              rewardedBreak(() => {
                started = true
                clearTimeout(timer)
                this.muteForFocusOrAd()
              }),
            )
              .then((withReward) => {
                const granted = Boolean(withReward)
                finish({
                  shown: true,
                  rewarded: granted,
                  reason: granted ? undefined : 'dismissed',
                })
              })
              .catch(() => finish({ shown: false, rewarded: false, reason: 'sdk_error' }))
          } catch {
            finish({ shown: false, rewarded: false, reason: 'sdk_error' })
          }
        })
      }

      if (typeof this.env.adBreak === 'function') {
        const adBreakFn = this.env.adBreak
        return await new Promise<AdResult>((resolve) => {
          let settled = false
          let started = false
          const finish = (result: AdResult) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(result)
          }
          const timer = setTimeout(() => {
            if (!started) {
              finish({ shown: false, rewarded: false, reason: 'start_deadline_timeout' })
            }
          }, this.rewardedDeadlineMs)

          try {
            adBreakFn({
              type: 'reward',
              name: adUnitId,
              beforeReward: (showAdFn) => {
                started = true
                clearTimeout(timer)
                showAdFn()
              },
              beforeAd: () => {
                started = true
                clearTimeout(timer)
                this.muteForFocusOrAd()
              },
              afterAd: () => {
                this.unmuteFromFocusOrAd()
              },
              adViewed: () => finish({ shown: true, rewarded: true }),
              adDismissed: () => finish({ shown: true, rewarded: false, reason: 'dismissed' }),
              adBreakDone: (info) => {
                if (
                  info?.breakStatus &&
                  info.breakStatus !== 'viewed' &&
                  info.breakStatus !== 'dismissed'
                ) {
                  finish({ shown: false, rewarded: false, reason: info.breakStatus })
                }
              },
            })
          } catch {
            finish({ shown: false, rewarded: false, reason: 'adbreak_error' })
          }
        })
      }

      return { shown: false, rewarded: false, reason: 'no_ad_provider' }
    } finally {
      this.adInFlight = false
      this.unmuteFromFocusOrAd()
    }
  }

  private withDeadline(
    promise: Promise<AdResult>,
    deadlineMs: number,
    timeoutReason: string,
  ): Promise<AdResult> {
    return new Promise<AdResult>((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          resolve({ shown: false, rewarded: false, reason: timeoutReason })
        }
      }, deadlineMs)

      promise
        .then((res) => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            resolve(res)
          }
        })
        .catch(() => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            resolve({ shown: false, rewarded: false, reason: 'ad_error' })
          }
        })
    })
  }
}
