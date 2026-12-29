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

export interface MiniGameRewardedVideoAdLike {
  load(): Promise<void>
  show(): Promise<void>
  onClose(cb: (res?: { isEnded?: boolean }) => void): void
  offClose?(cb: (res?: { isEnded?: boolean }) => void): void
  onError?(cb: (err?: unknown) => void): void
  offError?(cb: (err?: unknown) => void): void
}

export interface MiniGameInterstitialAdLike {
  load?(): Promise<void>
  show(): Promise<void>
  onClose?(cb: () => void): void
  offClose?(cb: () => void): void
  onError?(cb: (err?: unknown) => void): void
  offError?(cb: (err?: unknown) => void): void
  destroy?(): void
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
  createInterstitialAd?(opts: { adUnitId: string }): MiniGameInterstitialAdLike
  createRewardedVideoAd?(opts: { adUnitId: string }): MiniGameRewardedVideoAdLike
}

export interface AudioContextLike {
  state?: 'suspended' | 'running' | 'closed'
  suspend?(): Promise<void> | void
  resume?(): Promise<void> | void
}

export interface PlaygamaBridgeLike {
  initialize?(): Promise<void> | void
  storage?: {
    get?(key: string): Promise<string | null> | string | null
    set?(key: string, value: string): Promise<void> | void
    delete?(key: string): Promise<void> | void
  }
  advertisement?: {
    showInterstitial?(): Promise<void> | void
    showRewarded?(): Promise<boolean> | void
    on?(event: string, cb: (state: string) => void): void
    off?(event: string, cb: (state: string) => void): void
    interstitialState?: string
    rewardedState?: string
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
  showAd?(type?: 'interstitial' | 'rewarded'): Promise<boolean | void> | void
  on?(event: string, cb: (state?: unknown) => void): void
  off?(event: string, cb: (state?: unknown) => void): void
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

export interface AdShowOptions {
  /** Override start timeout in ms before an ad begins playback. */
  startTimeoutMs?: number
  /** Override completion timeout in ms once an ad has started playback. */
  completionTimeoutMs?: number
  /** Optional AbortSignal to cancel an in-flight ad cleanly. */
  signal?: AbortSignal
}

export interface RewardedAdShowOptions extends AdShowOptions {
  /** Fired AT MOST ONCE and ONLY on explicit verified completion before timeout/cancel/unmount. */
  onReward?: () => void
}

export interface GameBridgeOptions {
  env?: GameBridgeEnv
  now?: () => number
  interstitialThrottleMs?: number
  interstitialDeadlineMs?: number
  rewardedDeadlineMs?: number
  /** Maximum time in ms allowed for an ad to complete after starting (default: 45_000 ms). */
  completionTimeoutMs?: number
  /** Optional bridge-level hook fired AT MOST ONCE per explicitly verified rewarded ad completion. */
  onRewardGranted?: (info: { adUnitId: string; host: RuntimeHost }) => void
}

export const DEFAULT_INTERSTITIAL_THROTTLE_MS = 180_000
export const DEFAULT_AD_START_DEADLINE_MS = 4_000
export const DEFAULT_AD_COMPLETION_TIMEOUT_MS = 45_000

function isDomClobberedObject(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== 'object') return false
  if (typeof HTMLElement !== 'undefined' && candidate instanceof HTMLElement) return true
  if (typeof Element !== 'undefined' && candidate instanceof Element) return true
  const node = candidate as {
    nodeType?: unknown
    tagName?: unknown
    item?: unknown
    namedItem?: unknown
  }
  if (typeof node.nodeType === 'number' || typeof node.tagName === 'string') return true
  if (typeof node.item === 'function' && typeof node.namedItem === 'function') return true
  return false
}

function isMiniGameRuntime(candidate: unknown): candidate is MiniGameSdkLike {
  if (!candidate || typeof candidate !== 'object' || isDomClobberedObject(candidate)) {
    return false
  }
  const sdk = candidate as MiniGameSdkLike
  return (
    typeof sdk.getSystemInfoSync === 'function' ||
    typeof sdk.getWindowInfo === 'function' ||
    typeof sdk.createRewardedVideoAd === 'function' ||
    typeof sdk.createInterstitialAd === 'function' ||
    typeof sdk.getStorageSync === 'function' ||
    typeof sdk.createWebAudioContext === 'function' ||
    typeof sdk.onHide === 'function'
  )
}

function isPlaygamaRuntime(candidate: unknown): candidate is PlaygamaBridgeLike {
  if (!candidate || typeof candidate !== 'object' || isDomClobberedObject(candidate)) {
    return false
  }
  const b = candidate as PlaygamaBridgeLike
  return (
    typeof b.initialize === 'function' ||
    (Boolean(b.advertisement) &&
      typeof b.advertisement === 'object' &&
      !isDomClobberedObject(b.advertisement)) ||
    (Boolean(b.storage) &&
      typeof b.storage === 'object' &&
      !isDomClobberedObject(b.storage) &&
      (typeof b.storage.get === 'function' || typeof b.storage.set === 'function')) ||
    (Boolean(b.game) && typeof b.game === 'object' && typeof b.game.on === 'function')
  )
}

function isPokiRuntime(candidate: unknown): candidate is PokiSdkLike {
  if (!candidate || typeof candidate !== 'object' || isDomClobberedObject(candidate)) {
    return false
  }
  const p = candidate as PokiSdkLike
  return (
    typeof p.init === 'function' ||
    typeof p.commercialBreak === 'function' ||
    typeof p.rewardedBreak === 'function' ||
    typeof p.gameplayStart === 'function'
  )
}

function isCrazyGamesRuntime(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== 'object' || isDomClobberedObject(candidate)) {
    return false
  }
  const cg = candidate as { SDK?: CrazyGamesSdkLike & { init?: unknown } }
  if (!cg.SDK || typeof cg.SDK !== 'object' || isDomClobberedObject(cg.SDK)) {
    return false
  }
  return typeof cg.SDK.ad?.requestAd === 'function' || typeof cg.SDK.init === 'function'
}

function isGdRuntime(candidate: unknown): candidate is GameDistributionSdkLike {
  if (!candidate || typeof candidate !== 'object' || isDomClobberedObject(candidate)) {
    return false
  }
  return typeof (candidate as GameDistributionSdkLike).showAd === 'function'
}

function isThenable<T = unknown>(value: unknown): value is PromiseLike<T> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function extractAdStateName(payload: unknown): string {
  if (typeof payload === 'string') return payload.toLowerCase()
  if (payload && typeof payload === 'object') {
    const rec = payload as { state?: unknown; name?: unknown }
    if (typeof rec.state === 'string') return rec.state.toLowerCase()
    if (typeof rec.name === 'string') return rec.name.toLowerCase()
  }
  return ''
}

/**
 * Runtime host auto-detection in strict priority order:
 * tt -> xhs -> wx -> playgama -> poki -> cg -> gd -> web -> headless
 */
export function detectRuntimeHost(
  env: GameBridgeEnv = globalThis as unknown as GameBridgeEnv,
): RuntimeHost {
  if (isMiniGameRuntime(env.tt)) return 'tt'
  if (isMiniGameRuntime(env.xhs)) return 'xhs'
  if (isMiniGameRuntime(env.wx)) return 'wx'
  if (isPlaygamaRuntime(env.bridge) || isPlaygamaRuntime(env.PlaygamaBridge)) {
    return 'playgama'
  }
  if (isPokiRuntime(env.PokiSDK) || isPokiRuntime(env.window?.PokiSDK)) {
    return 'poki'
  }
  if (isCrazyGamesRuntime(env.CrazyGames)) return 'cg'
  if (isGdRuntime(env.gdsdk)) return 'gd'
  if (env.window && typeof env.window === 'object' && !isDomClobberedObject(env.window)) {
    return 'web'
  }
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
  private readonly completionTimeoutMs: number
  private readonly onRewardGranted?: (info: { adUnitId: string; host: RuntimeHost }) => void
  private readonly memory = new Map<string, string>()
  private readonly rewardedVideoAds = new Map<string, MiniGameRewardedVideoAdLike>()
  private readonly interstitialAds = new Map<string, MiniGameInterstitialAdLike>()
  private readonly lifecycleHandlers = new Set<LifecycleHandlers>()
  private readonly lifecycleUnbinds = new Set<() => void>()

  private audioCtx: AudioContextLike | null = null
  private userMuted = false
  private focusMuted = false
  private adMuted = false
  private focusPaused = false
  private adPaused = false
  private lastInterstitialAt: number | null = null
  private adInFlight = false
  private activeAdCancel: ((reason: string) => void) | null = null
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
    this.completionTimeoutMs =
      options.completionTimeoutMs ?? DEFAULT_AD_COMPLETION_TIMEOUT_MS
    this.onRewardGranted = options.onRewardGranted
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
        if (raw === undefined || raw === null) return null
        return typeof raw === 'string' ? raw : null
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
    this.syncAudioContextState()
  }

  isAudioMuted(): boolean {
    return this.userMuted || this.focusMuted || this.adMuted
  }

  isAdInFlight(): boolean {
    return this.adInFlight
  }

  private syncAudioContextState(): void {
    if (this.isAudioMuted()) {
      void this.audioCtx?.suspend?.()
    } else {
      void this.audioCtx?.resume?.()
    }
  }

  private notifyPause(): void {
    for (const handlers of this.lifecycleHandlers) {
      try {
        handlers.onPause?.()
      } catch {
        // isolate user lifecycle handler errors
      }
    }
  }

  private notifyResume(): void {
    for (const handlers of this.lifecycleHandlers) {
      try {
        handlers.onResume?.()
      } catch {
        // isolate user lifecycle handler errors
      }
    }
  }

  private enterAdState(): void {
    this.adMuted = true
    this.syncAudioContextState()
    if (!this.adPaused) {
      this.adPaused = true
      if (!this.focusPaused) {
        this.notifyPause()
      }
    }
  }

  private exitAdState(): void {
    this.adMuted = false
    this.syncAudioContextState()
    if (this.adPaused) {
      this.adPaused = false
      if (!this.focusPaused) {
        this.notifyResume()
      }
    }
  }

  /**
   * Unmounts/disposes active lifecycle listeners and immediately settles any hung/in-flight ad,
   * clearing `in_flight` and restoring audio/pause state so the game and future requests recover cleanly.
   */
  dispose(): void {
    if (this.activeAdCancel) {
      const cancel = this.activeAdCancel
      this.activeAdCancel = null
      cancel('unmounted')
    }
    this.adInFlight = false
    this.exitAdState()
    for (const ad of this.interstitialAds.values()) {
      try {
        ad.destroy?.()
      } catch {
        // ignore ad cleanup errors
      }
    }
    this.interstitialAds.clear()
    this.rewardedVideoAds.clear()
    for (const unbind of [...this.lifecycleUnbinds]) {
      unbind()
    }
    this.lifecycleUnbinds.clear()
    this.lifecycleHandlers.clear()
  }

  /** Alias for `dispose()` when an ad/runtime adapter unmounts. */
  unmount(): void {
    this.dispose()
  }

  bindLifecycle(handlers: LifecycleHandlers): () => void {
    this.lifecycleHandlers.add(handlers)
    const handlePause = () => {
      this.focusMuted = true
      this.syncAudioContextState()
      const wasPaused = this.focusPaused || this.adPaused
      this.focusPaused = true
      if (!wasPaused) {
        handlers.onPause?.()
      }
    }
    const handleResume = () => {
      this.focusMuted = false
      this.syncAudioContextState()
      const wasFocusPaused = this.focusPaused
      this.focusPaused = false
      if (wasFocusPaused && !this.adPaused) {
        handlers.onResume?.()
      }
    }

    let detachPlatform: () => void

    if (this.miniSdk?.onHide && this.miniSdk?.onShow) {
      this.miniSdk.onHide(handlePause)
      this.miniSdk.onShow(handleResume)
      detachPlatform = () => {
        this.miniSdk?.offHide?.(handlePause)
        this.miniSdk?.offShow?.(handleResume)
      }
    } else if (this.playgama?.game?.on) {
      const cb = (state: string) => {
        if (state === 'hidden') handlePause()
        else handleResume()
      }
      this.playgama.game.on('visibility_state_changed', cb)
      detachPlatform = () => {
        this.playgama?.game?.off?.('visibility_state_changed', cb)
      }
    } else {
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

      detachPlatform = () => {
        doc?.removeEventListener?.('visibilitychange', onVis)
        win?.removeEventListener?.('blur', handlePause)
        win?.removeEventListener?.('focus', handleResume)
      }
    }

    let detached = false
    const unbind = () => {
      if (detached) return
      detached = true
      detachPlatform()
      this.lifecycleHandlers.delete(handlers)
      this.lifecycleUnbinds.delete(unbind)
    }
    this.lifecycleUnbinds.add(unbind)
    return unbind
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

  // --- Interstitial adBreak (180s throttle + start & completion timeouts + re-entry lock) ---

  async showInterstitial(
    placementName = 'level_complete',
    options?: AdShowOptions,
  ): Promise<AdResult> {
    if (this.adInFlight) {
      return { shown: false, rewarded: false, reason: 'in_flight' }
    }
    if (options?.signal?.aborted) {
      return { shown: false, rewarded: false, reason: 'cancelled' }
    }

    const nowMs = this.now()
    if (
      this.lastInterstitialAt !== null &&
      nowMs - this.lastInterstitialAt < this.interstitialThrottleMs
    ) {
      return { shown: false, rewarded: false, reason: 'throttled' }
    }

    const startTimeoutMs = Math.max(1, options?.startTimeoutMs ?? this.interstitialDeadlineMs)
    const completionTimeoutMs = Math.max(1, options?.completionTimeoutMs ?? this.completionTimeoutMs)

    if (this.miniSdk?.createInterstitialAd) {
      const miniSdk = this.miniSdk
      const adUnitId = placementName.trim() || 'level_complete'
      const res = await this.runManagedAdSession(
        { isRewarded: false, startTimeoutMs, completionTimeoutMs, signal: options?.signal },
        (session) => {
          try {
            let ad = this.interstitialAds.get(adUnitId)
            if (!ad) {
              ad = miniSdk.createInterstitialAd!({ adUnitId })
              this.interstitialAds.set(adUnitId, ad)
            }
            const hasOnClose = typeof ad.onClose === 'function'
            const onClose = () => {
              if (session.isSettled()) return
              session.complete({ shown: true, rewarded: false })
            }
            const onError = () => {
              if (session.isSettled()) return
              session.fail('sdk_error')
            }
            session.registerCleanup(() => {
              ad?.offClose?.(onClose)
              ad?.offError?.(onError)
            })
            if (hasOnClose) {
              ad.onClose!(onClose)
            }
            ad.onError?.(onError)
            const loadPromise =
              typeof ad.load === 'function' ? Promise.resolve(ad.load()) : Promise.resolve()
            loadPromise
              .then(() => {
                if (session.isSettled()) return
                session.markStarted()
                return ad!.show()
              })
              .then(() => {
                if (!hasOnClose && !session.isSettled()) {
                  session.complete({ shown: true, rewarded: false })
                }
              })
              .catch(() => {
                session.fail('load_or_show_failed')
              })
          } catch {
            session.fail('load_or_show_failed')
          }
        },
      )
      if (res.shown) this.lastInterstitialAt = this.now()
      return res
    }

    if (this.playgama?.advertisement?.showInterstitial) {
      const adv = this.playgama.advertisement
      const res = await this.runManagedAdSession(
        { isRewarded: false, startTimeoutMs, completionTimeoutMs, signal: options?.signal },
        (session) => {
          try {
            const hasStateEvents = typeof adv.on === 'function'
            let retIsPromise = false
            const onState = (rawState: unknown) => {
              if (session.isSettled()) return
              const state = extractAdStateName(rawState)
              if (state === 'opened' || state === 'started' || state === 'showing') {
                session.markStarted()
              } else if (state === 'failed') {
                session.fail('ad_error')
              } else if (state === 'closed' && !retIsPromise) {
                session.complete({ shown: true, rewarded: false })
              }
            }
            if (hasStateEvents) {
              adv.on!('interstitial_state_changed', onState)
              adv.on!('advertisement_state_changed', onState)
              session.registerCleanup(() => {
                adv.off?.('interstitial_state_changed', onState)
                adv.off?.('advertisement_state_changed', onState)
              })
            }

            const ret = adv.showInterstitial!()
            retIsPromise = isThenable(ret)
            if (retIsPromise) {
              if (!hasStateEvents || extractAdStateName(adv.interstitialState) === 'opened') {
                session.markStarted()
              }
              Promise.resolve(ret)
                .then(() => session.complete({ shown: true, rewarded: false }))
                .catch(() => session.fail('ad_error'))
            } else if (!hasStateEvents) {
              session.markStarted()
              session.complete({ shown: true, rewarded: false })
            }
          } catch {
            session.fail('ad_error')
          }
        },
      )
      if (res.shown) this.lastInterstitialAt = this.now()
      return res
    }

    if (this.poki?.commercialBreak) {
      const wasPlaying = this.gameplayActive
      if (wasPlaying) this.gameplayStop()
      const poki = this.poki
      const res = await this.runManagedAdSession(
        { isRewarded: false, startTimeoutMs, completionTimeoutMs, signal: options?.signal },
        (session) => {
          try {
            Promise.resolve(
              poki.commercialBreak!(() => {
                session.markStarted()
              }),
            )
              .then(() => session.complete({ shown: true, rewarded: false }))
              .catch(() => session.fail('sdk_error'))
          } catch {
            session.fail('sdk_error')
          }
        },
      )
      if (wasPlaying && res.reason !== 'unmounted' && !this.focusPaused) {
        this.gameplayStart()
      }
      if (res.shown) this.lastInterstitialAt = this.now()
      return res
    }

    if (this.env.CrazyGames?.SDK?.ad?.requestAd) {
      const cgAd = this.env.CrazyGames.SDK.ad
      const res = await this.runManagedAdSession(
        { isRewarded: false, startTimeoutMs, completionTimeoutMs, signal: options?.signal },
        (session) => {
          try {
            cgAd.requestAd!('midgame', {
              adStarted: () => session.markStarted(),
              adFinished: () => session.complete({ shown: true, rewarded: false }),
              adError: () => session.fail('sdk_error'),
            })
          } catch {
            session.fail('sdk_error')
          }
        },
      )
      if (res.shown) this.lastInterstitialAt = this.now()
      return res
    }

    if (this.env.gdsdk?.showAd) {
      const gdsdk = this.env.gdsdk
      const res = await this.runManagedAdSession(
        { isRewarded: false, startTimeoutMs, completionTimeoutMs, signal: options?.signal },
        (session) => {
          try {
            const hasStateEvents = typeof gdsdk.on === 'function'
            const onState = (rawState: unknown) => {
              if (session.isSettled()) return
              const state = extractAdStateName(rawState)
              if (
                state === 'opened' ||
                state === 'started' ||
                state === 'showing' ||
                state === 'impression' ||
                state === 'sdk_game_pause'
              ) {
                session.markStarted()
              } else if (state === 'failed' || state === 'ad_error') {
                session.fail('ad_error')
              }
            }
            if (hasStateEvents) {
              gdsdk.on!('advertisement_state_changed', onState)
              gdsdk.on!('SDK_GAME_PAUSE', onState)
              session.registerCleanup(() => {
                gdsdk.off?.('advertisement_state_changed', onState)
                gdsdk.off?.('SDK_GAME_PAUSE', onState)
              })
            }

            const ret = gdsdk.showAd!('interstitial')
            if (isThenable(ret)) {
              if (!hasStateEvents) {
                session.markStarted()
              }
              Promise.resolve(ret)
                .then(() => session.complete({ shown: true, rewarded: false }))
                .catch(() => session.fail('ad_error'))
            } else if (!hasStateEvents) {
              session.markStarted()
              session.complete({ shown: true, rewarded: false })
            }
          } catch {
            session.fail('ad_error')
          }
        },
      )
      if (res.shown) this.lastInterstitialAt = this.now()
      return res
    }

    if (typeof this.env.adBreak === 'function') {
      const adBreakFn = this.env.adBreak
      const res = await this.runManagedAdSession(
        { isRewarded: false, startTimeoutMs, completionTimeoutMs, signal: options?.signal },
        (session) => {
          try {
            adBreakFn({
              type: 'next',
              name: placementName,
              beforeAd: () => {
                session.markStarted()
              },
              afterAd: () => {
                if (!session.isSettled()) {
                  this.adMuted = false
                  this.syncAudioContextState()
                }
              },
              adBreakDone: (info) => {
                const viewed = info?.breakStatus === 'viewed' || session.hasStarted()
                session.complete({
                  shown: viewed,
                  rewarded: false,
                  reason: viewed ? undefined : (info?.breakStatus ?? 'not_shown'),
                })
              },
            })
          } catch {
            session.fail('adbreak_error')
          }
        },
      )
      if (res.shown) this.lastInterstitialAt = this.now()
      return res
    }

    return { shown: false, rewarded: false, reason: 'no_ad_provider' }
  }

  // --- Rewarded Video (start & completion timeouts + at-most-once verified rewarding) ---

  async showRewardedVideo(
    adUnitId: string,
    options?: RewardedAdShowOptions,
  ): Promise<AdResult> {
    if (!adUnitId || adUnitId.trim().length === 0) {
      return { shown: false, rewarded: false, reason: 'missing_ad_unit_id' }
    }
    if (this.adInFlight) {
      return { shown: false, rewarded: false, reason: 'in_flight' }
    }
    if (options?.signal?.aborted) {
      return { shown: false, rewarded: false, reason: 'cancelled' }
    }

    const startTimeoutMs = Math.max(1, options?.startTimeoutMs ?? this.rewardedDeadlineMs)
    const completionTimeoutMs = Math.max(1, options?.completionTimeoutMs ?? this.completionTimeoutMs)

    if (this.miniSdk?.createRewardedVideoAd) {
      const miniSdk = this.miniSdk
      return await this.runManagedAdSession(
        {
          isRewarded: true,
          adUnitId,
          startTimeoutMs,
          completionTimeoutMs,
          signal: options?.signal,
          onReward: options?.onReward,
        },
        (session) => {
          try {
            let ad = this.rewardedVideoAds.get(adUnitId)
            if (!ad) {
              ad = miniSdk.createRewardedVideoAd!({ adUnitId })
              this.rewardedVideoAds.set(adUnitId, ad)
            }
            const onClose = (res?: { isEnded?: boolean }) => {
              if (session.isSettled()) return
              const rewarded = res === undefined ? true : res.isEnded === true
              session.complete(
                { shown: true, rewarded, reason: rewarded ? undefined : 'dismissed' },
                rewarded,
              )
            }
            const onError = () => {
              if (session.isSettled()) return
              session.fail('sdk_error')
            }
            session.registerCleanup(() => {
              ad?.offClose?.(onClose)
              ad?.offError?.(onError)
            })
            ad.onClose(onClose)
            ad.onError?.(onError)
            Promise.resolve(ad.load())
              .then(() => {
                if (session.isSettled()) return
                session.markStarted()
                return ad!.show()
              })
              .catch(() => {
                session.fail('load_or_show_failed')
              })
          } catch {
            session.fail('load_or_show_failed')
          }
        },
      )
    }

    if (this.playgama?.advertisement?.showRewarded) {
      const adv = this.playgama.advertisement
      return await this.runManagedAdSession(
        {
          isRewarded: true,
          adUnitId,
          startTimeoutMs,
          completionTimeoutMs,
          signal: options?.signal,
          onReward: options?.onReward,
        },
        (session) => {
          try {
            const hasStateEvents = typeof adv.on === 'function'
            let sawRewardedState = false
            let retIsPromise = false
            const onState = (rawState: unknown) => {
              if (session.isSettled()) return
              const state = extractAdStateName(rawState)
              if (state === 'opened' || state === 'started' || state === 'showing') {
                session.markStarted()
              } else if (state === 'rewarded') {
                session.markStarted()
                sawRewardedState = true
              } else if (state === 'failed') {
                session.fail('ad_error')
              } else if (state === 'closed' && !retIsPromise) {
                session.complete(
                  {
                    shown: true,
                    rewarded: sawRewardedState,
                    reason: sawRewardedState ? undefined : 'dismissed',
                  },
                  sawRewardedState,
                )
              }
            }
            if (hasStateEvents) {
              adv.on!('rewarded_state_changed', onState)
              adv.on!('advertisement_state_changed', onState)
              session.registerCleanup(() => {
                adv.off?.('rewarded_state_changed', onState)
                adv.off?.('advertisement_state_changed', onState)
              })
            }

            const ret = adv.showRewarded!()
            retIsPromise = isThenable<boolean | void>(ret)
            if (retIsPromise) {
              if (!hasStateEvents || extractAdStateName(adv.rewardedState) === 'opened') {
                session.markStarted()
              }
              Promise.resolve(ret)
                .then((ok) => {
                  const granted =
                    ok === false
                      ? false
                      : ok === true
                        ? true
                        : hasStateEvents
                          ? sawRewardedState
                          : true
                  session.complete(
                    { shown: true, rewarded: granted, reason: granted ? undefined : 'dismissed' },
                    granted,
                  )
                })
                .catch(() => session.fail('ad_error'))
            } else if (!hasStateEvents) {
              session.markStarted()
              session.complete({ shown: true, rewarded: true }, true)
            }
          } catch {
            session.fail('ad_error')
          }
        },
      )
    }

    if (this.poki?.rewardedBreak) {
      const wasPlaying = this.gameplayActive
      if (wasPlaying) this.gameplayStop()
      const poki = this.poki
      const res = await this.runManagedAdSession(
        {
          isRewarded: true,
          adUnitId,
          startTimeoutMs,
          completionTimeoutMs,
          signal: options?.signal,
          onReward: options?.onReward,
        },
        (session) => {
          try {
            Promise.resolve(
              poki.rewardedBreak!(() => {
                session.markStarted()
              }),
            )
              .then((withReward) => {
                const granted = Boolean(withReward)
                session.complete(
                  {
                    shown: true,
                    rewarded: granted,
                    reason: granted ? undefined : 'dismissed',
                  },
                  granted,
                )
              })
              .catch(() => session.fail('sdk_error'))
          } catch {
            session.fail('sdk_error')
          }
        },
      )
      if (wasPlaying && res.reason !== 'unmounted' && !this.focusPaused) {
        this.gameplayStart()
      }
      return res
    }

    if (this.env.CrazyGames?.SDK?.ad?.requestAd) {
      const cgAd = this.env.CrazyGames.SDK.ad
      return await this.runManagedAdSession(
        {
          isRewarded: true,
          adUnitId,
          startTimeoutMs,
          completionTimeoutMs,
          signal: options?.signal,
          onReward: options?.onReward,
        },
        (session) => {
          try {
            cgAd.requestAd!('rewarded', {
              adStarted: () => session.markStarted(),
              adFinished: () => session.complete({ shown: true, rewarded: true }, true),
              adError: () => session.fail('sdk_error'),
            })
          } catch {
            session.fail('sdk_error')
          }
        },
      )
    }

    if (this.env.gdsdk?.showAd) {
      const gdsdk = this.env.gdsdk
      return await this.runManagedAdSession(
        {
          isRewarded: true,
          adUnitId,
          startTimeoutMs,
          completionTimeoutMs,
          signal: options?.signal,
          onReward: options?.onReward,
        },
        (session) => {
          try {
            const hasStateEvents = typeof gdsdk.on === 'function'
            let sawRewardedEvent = false
            const onState = (rawState: unknown) => {
              if (session.isSettled()) return
              const state = extractAdStateName(rawState)
              if (
                state === 'opened' ||
                state === 'started' ||
                state === 'showing' ||
                state === 'impression' ||
                state === 'sdk_game_pause'
              ) {
                session.markStarted()
              } else if (state === 'rewarded' || state === 'sdk_rewarded_watch_complete') {
                session.markStarted()
                sawRewardedEvent = true
              } else if (state === 'failed' || state === 'ad_error') {
                session.fail('ad_error')
              }
            }
            if (hasStateEvents) {
              gdsdk.on!('advertisement_state_changed', onState)
              gdsdk.on!('SDK_GAME_PAUSE', onState)
              gdsdk.on!('SDK_REWARDED_WATCH_COMPLETE', onState)
              session.registerCleanup(() => {
                gdsdk.off?.('advertisement_state_changed', onState)
                gdsdk.off?.('SDK_GAME_PAUSE', onState)
                gdsdk.off?.('SDK_REWARDED_WATCH_COMPLETE', onState)
              })
            }

            const ret = gdsdk.showAd!('rewarded')
            if (isThenable<boolean | void>(ret)) {
              if (!hasStateEvents) {
                session.markStarted()
              }
              Promise.resolve(ret)
                .then((ok) => {
                  const granted =
                    ok === false
                      ? false
                      : ok === true
                        ? true
                        : hasStateEvents
                          ? sawRewardedEvent
                          : true
                  session.complete(
                    { shown: true, rewarded: granted, reason: granted ? undefined : 'dismissed' },
                    granted,
                  )
                })
                .catch(() => session.fail('ad_error'))
            } else if (!hasStateEvents) {
              session.markStarted()
              session.complete({ shown: true, rewarded: true }, true)
            }
          } catch {
            session.fail('ad_error')
          }
        },
      )
    }

    if (typeof this.env.adBreak === 'function') {
      const adBreakFn = this.env.adBreak
      return await this.runManagedAdSession(
        {
          isRewarded: true,
          adUnitId,
          startTimeoutMs,
          completionTimeoutMs,
          signal: options?.signal,
          onReward: options?.onReward,
        },
        (session) => {
          try {
            adBreakFn({
              type: 'reward',
              name: adUnitId,
              beforeReward: (showAdFn) => {
                if (session.isSettled()) return
                session.markStarted()
                showAdFn()
              },
              beforeAd: () => {
                session.markStarted()
              },
              afterAd: () => {
                if (!session.isSettled()) {
                  this.adMuted = false
                  this.syncAudioContextState()
                }
              },
              adViewed: () => session.complete({ shown: true, rewarded: true }, true),
              adDismissed: () =>
                session.complete({ shown: true, rewarded: false, reason: 'dismissed' }, false),
              adBreakDone: (info) => {
                if (session.isSettled()) return
                const reason =
                  info?.breakStatus === 'viewed'
                    ? 'unverified_completion'
                    : (info?.breakStatus ?? 'not_shown')
                session.complete({ shown: session.hasStarted(), rewarded: false, reason }, false)
              },
            })
          } catch {
            session.fail('adbreak_error')
          }
        },
      )
    }

    return { shown: false, rewarded: false, reason: 'no_ad_provider' }
  }

  private runManagedAdSession(
    config: {
      isRewarded: boolean
      adUnitId?: string
      startTimeoutMs: number
      completionTimeoutMs: number
      signal?: AbortSignal
      onReward?: () => void
    },
    invoke: (session: {
      markStarted: () => void
      hasStarted: () => boolean
      isSettled: () => boolean
      complete: (result: AdResult, verifiedReward?: boolean) => void
      fail: (reason: string) => void
      registerCleanup: (fn: () => void) => void
    }) => void,
  ): Promise<AdResult> {
    this.adInFlight = true
    this.enterAdState()

    return new Promise<AdResult>((resolve) => {
      let settled = false
      let started = false
      let rewardGranted = false
      let startTimer: ReturnType<typeof setTimeout> | null = null
      let completionTimer: ReturnType<typeof setTimeout> | null = null
      const cleanups: Array<() => void> = []

      const clearTimers = () => {
        if (startTimer !== null) {
          clearTimeout(startTimer)
          startTimer = null
        }
        if (completionTimer !== null) {
          clearTimeout(completionTimer)
          completionTimer = null
        }
      }

      const settle = (result: AdResult, verifiedReward = false) => {
        if (settled) return
        settled = true
        clearTimers()
        if (this.activeAdCancel === cancelFromOutside) {
          this.activeAdCancel = null
        }
        for (const fn of cleanups) {
          try {
            fn()
          } catch {
            // ignore cleanup errors
          }
        }
        cleanups.length = 0
        this.adInFlight = false
        this.exitAdState()

        const grantReward =
          config.isRewarded &&
          verifiedReward &&
          result.shown &&
          result.rewarded &&
          !rewardGranted

        const finalResult: AdResult = grantReward
          ? { shown: true, rewarded: true, ...(result.reason !== undefined ? { reason: result.reason } : {}) }
          : {
              shown: Boolean(result.shown),
              rewarded: false,
              ...(result.reason !== undefined ? { reason: result.reason } : {}),
            }

        if (grantReward) {
          rewardGranted = true
          try {
            config.onReward?.()
          } catch {
            // isolate reward callback errors so ad state remains clean
          }
          try {
            this.onRewardGranted?.({
              adUnitId: config.adUnitId ?? '',
              host: this.host,
            })
          } catch {
            // isolate reward callback errors
          }
        }

        resolve(finalResult)
      }

      const cancelFromOutside = (reason: string) => {
        settle({ shown: false, rewarded: false, reason }, false)
      }
      this.activeAdCancel = cancelFromOutside

      if (config.signal) {
        const onAbort = () => settle({ shown: false, rewarded: false, reason: 'cancelled' }, false)
        if (config.signal.aborted) {
          onAbort()
          return
        }
        config.signal.addEventListener('abort', onAbort, { once: true })
        cleanups.push(() => config.signal?.removeEventListener('abort', onAbort))
      }

      startTimer = setTimeout(() => {
        if (!started) {
          settle({ shown: false, rewarded: false, reason: 'start_deadline_timeout' }, false)
        }
      }, config.startTimeoutMs)

      const markStarted = () => {
        if (settled || started) return
        started = true
        if (startTimer !== null) {
          clearTimeout(startTimer)
          startTimer = null
        }
        this.adMuted = true
        this.syncAudioContextState()
        completionTimer = setTimeout(() => {
          settle({ shown: false, rewarded: false, reason: 'completion_timeout' }, false)
        }, config.completionTimeoutMs)
      }

      invoke({
        markStarted,
        hasStarted: () => started,
        isSettled: () => settled,
        complete: (result, verifiedReward = false) => settle(result, verifiedReward),
        fail: (reason) => settle({ shown: false, rewarded: false, reason }, false),
        registerCleanup: (fn) => {
          if (settled) {
            try {
              fn()
            } catch {
              // ignore
            }
          } else {
            cleanups.push(fn)
          }
        },
      })
    })
  }
}

// --- Secure H5 Portal Parent <-> Child <iframe> postMessage Bridge ---

export const PORTAL_IFRAME_CHANNEL = 'aisaas:portal-bridge' as const

export interface PortalPostMessageTarget {
  postMessage(message: unknown, targetOrigin: string): void
}

export interface PortalMessageEventLike {
  readonly origin: string
  readonly source: unknown
  readonly data: unknown
}

export interface PortalWindowLike {
  readonly parent?: PortalPostMessageTarget | null
  addEventListener(type: 'message', listener: (event: PortalMessageEventLike) => void): void
  removeEventListener(type: 'message', listener: (event: PortalMessageEventLike) => void): void
}

export interface PortalIframeElementLike {
  readonly contentWindow: PortalPostMessageTarget | null
}

export type PortalChildToHostMessage =
  | {
      channel: typeof PORTAL_IFRAME_CHANNEL
      type: 'ready'
      slug?: string
      version?: string
    }
  | {
      channel: typeof PORTAL_IFRAME_CHANNEL
      type: 'gameplay_start'
      slug?: string
    }
  | {
      channel: typeof PORTAL_IFRAME_CHANNEL
      type: 'gameplay_stop'
      slug?: string
    }
  | {
      channel: typeof PORTAL_IFRAME_CHANNEL
      type: 'score'
      score: number
      moves?: number
      slug?: string
    }
  | {
      channel: typeof PORTAL_IFRAME_CHANNEL
      type: 'request_ad'
      adType: 'interstitial' | 'rewarded'
      placement?: string
      requestId: string
      slug?: string
    }

export type PortalHostToChildMessage =
  | {
      channel: typeof PORTAL_IFRAME_CHANNEL
      type: 'set_paused'
      paused: boolean
    }
  | {
      channel: typeof PORTAL_IFRAME_CHANNEL
      type: 'set_muted'
      muted: boolean
    }
  | {
      channel: typeof PORTAL_IFRAME_CHANNEL
      type: 'ad_result'
      requestId?: string
      result: AdResult
    }

export interface PortalIframeClientOptions {
  /** Strict parent portal origin (e.g. "https://arcade.example.com"); wildcard "*" is forbidden. */
  targetOrigin: string
  slug?: string
  version?: string
  window?: PortalWindowLike
  parentWindow?: PortalPostMessageTarget | null
  onPauseChange?: (paused: boolean) => void
  onMuteChange?: (muted: boolean) => void
  onAdResult?: (result: AdResult, requestId?: string) => void
}

export interface PortalIframeClient {
  readonly targetOrigin: string
  notifyReady(meta?: { slug?: string; version?: string }): boolean
  notifyGameplayStart(): boolean
  notifyGameplayStop(): boolean
  reportScore(score: number, moves?: number): boolean
  requestAd(
    adType: 'interstitial' | 'rewarded',
    options?: { placement?: string; timeoutMs?: number },
  ): Promise<AdResult>
  dispose(): void
}

export interface PortalIframeHostOptions {
  iframe: PortalIframeElementLike | (() => PortalIframeElementLike | null)
  /** Non-empty allowlist of explicit child game origins; wildcard "*" is forbidden. */
  allowedOrigins: readonly string[]
  /** Optional explicit child targetOrigin for outbound commands (defaults to verified child origin or first allowedOrigin). */
  targetOrigin?: string
  window?: PortalWindowLike
  onReady?: (info: { slug?: string; version?: string; origin: string }) => void
  onGameplayStart?: (info: { slug?: string; origin: string }) => void
  onGameplayStop?: (info: { slug?: string; origin: string }) => void
  onScore?: (info: { score: number; moves?: number; slug?: string; origin: string }) => void
  onRequestAd?: (req: {
    adType: 'interstitial' | 'rewarded'
    placement?: string
    requestId: string
    slug?: string
    origin: string
  }) => Promise<AdResult> | AdResult
}

export interface PortalIframeHost {
  readonly allowedOrigins: readonly string[]
  setPaused(paused: boolean): boolean
  setMuted(muted: boolean): boolean
  sendAdResult(result: AdResult, requestId?: string): boolean
  dispose(): void
}

function normalizeStrictPortalOrigin(rawOrigin: string, label: string): string {
  const trimmed = String(rawOrigin ?? '').trim()
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'null') {
    throw new Error(`${label} must be an explicit http(s) origin and must never be "*"`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid ${label}: "${trimmed}"`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http: or https: protocol (received "${parsed.protocol}")`)
  }
  return parsed.origin
}

/**
 * Child-frame `postMessage` bridge client for HTML5 portal games.
 * Enforces an explicit parent `targetOrigin` (rejecting `"*"`) and verifies incoming commands.
 */
export function createPortalIframeClient(
  options: PortalIframeClientOptions,
): PortalIframeClient {
  const targetOrigin = normalizeStrictPortalOrigin(options.targetOrigin, 'targetOrigin')
  const win =
    options.window ??
    (typeof globalThis.window !== 'undefined'
      ? (globalThis.window as unknown as PortalWindowLike)
      : undefined)

  const resolveParent = (): PortalPostMessageTarget | null => {
    if (options.parentWindow !== undefined) return options.parentWindow
    const parentCandidate = win?.parent ?? null
    if (!parentCandidate || (win && (parentCandidate as unknown) === (win as unknown))) {
      return null
    }
    return parentCandidate
  }

  let disposed = false
  let reqSeq = 0
  const pendingAds = new Map<
    string,
    {
      resolve: (res: AdResult) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  const postToParent = (message: PortalChildToHostMessage): boolean => {
    if (disposed) return false
    const parentWin = resolveParent()
    if (!parentWin || typeof parentWin.postMessage !== 'function') return false
    parentWin.postMessage(message, targetOrigin)
    return true
  }

  const onMessage = (event: PortalMessageEventLike) => {
    if (disposed) return
    if (event.origin !== targetOrigin) return
    const expectedParent = resolveParent()
    if (expectedParent && event.source !== expectedParent) return

    const payload = event.data
    if (!payload || typeof payload !== 'object') return
    const msg = payload as Partial<PortalHostToChildMessage>
    if (msg.channel !== PORTAL_IFRAME_CHANNEL) return

    if (msg.type === 'set_paused') {
      options.onPauseChange?.(Boolean(msg.paused))
    } else if (msg.type === 'set_muted') {
      options.onMuteChange?.(Boolean(msg.muted))
    } else if (msg.type === 'ad_result' && msg.result && typeof msg.result === 'object') {
      const adRes: AdResult = {
        shown: Boolean(msg.result.shown),
        rewarded: Boolean(msg.result.rewarded),
        ...(typeof msg.result.reason === 'string' ? { reason: msg.result.reason } : {}),
      }
      if (typeof msg.requestId === 'string') {
        const pending = pendingAds.get(msg.requestId)
        if (pending) {
          clearTimeout(pending.timer)
          pendingAds.delete(msg.requestId)
          pending.resolve(adRes)
        }
      }
      options.onAdResult?.(adRes, msg.requestId)
    }
  }

  win?.addEventListener('message', onMessage)

  return {
    targetOrigin,
    notifyReady(meta) {
      const slug = meta?.slug ?? options.slug
      const version = meta?.version ?? options.version
      return postToParent({
        channel: PORTAL_IFRAME_CHANNEL,
        type: 'ready',
        ...(slug ? { slug } : {}),
        ...(version ? { version } : {}),
      })
    },
    notifyGameplayStart() {
      return postToParent({
        channel: PORTAL_IFRAME_CHANNEL,
        type: 'gameplay_start',
        ...(options.slug ? { slug: options.slug } : {}),
      })
    },
    notifyGameplayStop() {
      return postToParent({
        channel: PORTAL_IFRAME_CHANNEL,
        type: 'gameplay_stop',
        ...(options.slug ? { slug: options.slug } : {}),
      })
    },
    reportScore(score, moves) {
      if (!Number.isFinite(score)) return false
      return postToParent({
        channel: PORTAL_IFRAME_CHANNEL,
        type: 'score',
        score,
        ...(typeof moves === 'number' && Number.isFinite(moves) ? { moves } : {}),
        ...(options.slug ? { slug: options.slug } : {}),
      })
    },
    requestAd(adType, adOpts) {
      if (disposed) {
        return Promise.resolve({ shown: false, rewarded: false, reason: 'unmounted' })
      }
      reqSeq += 1
      const requestId = `adreq_${reqSeq}`
      const timeoutMs = Math.max(
        1,
        adOpts?.timeoutMs ?? DEFAULT_AD_COMPLETION_TIMEOUT_MS,
      )
      return new Promise<AdResult>((resolve) => {
        const timer = setTimeout(() => {
          pendingAds.delete(requestId)
          resolve({ shown: false, rewarded: false, reason: 'completion_timeout' })
        }, timeoutMs)

        pendingAds.set(requestId, { resolve, timer })
        const sent = postToParent({
          channel: PORTAL_IFRAME_CHANNEL,
          type: 'request_ad',
          adType,
          requestId,
          ...(adOpts?.placement ? { placement: adOpts.placement } : {}),
          ...(options.slug ? { slug: options.slug } : {}),
        })
        if (!sent) {
          clearTimeout(timer)
          pendingAds.delete(requestId)
          resolve({ shown: false, rewarded: false, reason: 'no_parent_frame' })
        }
      })
    },
    dispose() {
      if (disposed) return
      disposed = true
      win?.removeEventListener('message', onMessage)
      for (const [, entry] of pendingAds) {
        clearTimeout(entry.timer)
        entry.resolve({ shown: false, rewarded: false, reason: 'unmounted' })
      }
      pendingAds.clear()
    },
  }
}

/**
 * Parent-portal `postMessage` bridge host for embedded `<iframe>` games.
 * Strictly validates `event.origin` against `allowedOrigins` and `event.source === iframe.contentWindow`.
 */
export function createPortalIframeHost(options: PortalIframeHostOptions): PortalIframeHost {
  if (!Array.isArray(options.allowedOrigins) || options.allowedOrigins.length === 0) {
    throw new Error('allowedOrigins must contain at least one explicit http(s) origin')
  }
  const normalizedOrigins = options.allowedOrigins.map((origin) =>
    normalizeStrictPortalOrigin(origin, 'allowedOrigins entry'),
  )
  const allowedSet = new Set<string>(normalizedOrigins)
  const explicitTargetOrigin =
    options.targetOrigin !== undefined
      ? normalizeStrictPortalOrigin(options.targetOrigin, 'targetOrigin')
      : null
  if (explicitTargetOrigin && !allowedSet.has(explicitTargetOrigin)) {
    throw new Error(`targetOrigin "${explicitTargetOrigin}" must be included in allowedOrigins`)
  }

  const win =
    options.window ??
    (typeof globalThis.window !== 'undefined'
      ? (globalThis.window as unknown as PortalWindowLike)
      : undefined)

  let disposed = false
  let verifiedChildOrigin: string | null = null

  const resolveContentWindow = (): PortalPostMessageTarget | null => {
    const iframeEl = typeof options.iframe === 'function' ? options.iframe() : options.iframe
    return iframeEl?.contentWindow ?? null
  }

  const postToChild = (message: PortalHostToChildMessage, originOverride?: string): boolean => {
    if (disposed) return false
    const contentWin = resolveContentWindow()
    if (!contentWin || typeof contentWin.postMessage !== 'function') return false
    const destinationOrigin =
      originOverride ?? explicitTargetOrigin ?? verifiedChildOrigin ?? normalizedOrigins[0]!
    contentWin.postMessage(message, destinationOrigin)
    return true
  }

  const onMessage = (event: PortalMessageEventLike) => {
    if (disposed) return
    const contentWin = resolveContentWindow()
    if (!contentWin || event.source !== contentWin) return
    if (!allowedSet.has(event.origin)) return

    const payload = event.data
    if (!payload || typeof payload !== 'object') return
    const msg = payload as Partial<PortalChildToHostMessage>
    if (msg.channel !== PORTAL_IFRAME_CHANNEL) return

    verifiedChildOrigin = event.origin

    switch (msg.type) {
      case 'ready':
        options.onReady?.({
          ...(typeof msg.slug === 'string' ? { slug: msg.slug } : {}),
          ...(typeof msg.version === 'string' ? { version: msg.version } : {}),
          origin: event.origin,
        })
        break
      case 'gameplay_start':
        options.onGameplayStart?.({
          ...(typeof msg.slug === 'string' ? { slug: msg.slug } : {}),
          origin: event.origin,
        })
        break
      case 'gameplay_stop':
        options.onGameplayStop?.({
          ...(typeof msg.slug === 'string' ? { slug: msg.slug } : {}),
          origin: event.origin,
        })
        break
      case 'score':
        if (typeof msg.score === 'number' && Number.isFinite(msg.score)) {
          options.onScore?.({
            score: msg.score,
            ...(typeof msg.moves === 'number' && Number.isFinite(msg.moves)
              ? { moves: msg.moves }
              : {}),
            ...(typeof msg.slug === 'string' ? { slug: msg.slug } : {}),
            origin: event.origin,
          })
        }
        break
      case 'request_ad': {
        if (msg.adType !== 'interstitial' && msg.adType !== 'rewarded') break
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : ''
        const replyOrigin = event.origin
        if (!options.onRequestAd) {
          postToChild(
            {
              channel: PORTAL_IFRAME_CHANNEL,
              type: 'ad_result',
              requestId,
              result: { shown: false, rewarded: false, reason: 'no_ad_provider' },
            },
            replyOrigin,
          )
          break
        }
        Promise.resolve(
          options.onRequestAd({
            adType: msg.adType,
            ...(typeof msg.placement === 'string' ? { placement: msg.placement } : {}),
            requestId,
            ...(typeof msg.slug === 'string' ? { slug: msg.slug } : {}),
            origin: replyOrigin,
          }),
        )
          .then((result) => {
            postToChild(
              {
                channel: PORTAL_IFRAME_CHANNEL,
                type: 'ad_result',
                requestId,
                result,
              },
              replyOrigin,
            )
          })
          .catch(() => {
            postToChild(
              {
                channel: PORTAL_IFRAME_CHANNEL,
                type: 'ad_result',
                requestId,
                result: { shown: false, rewarded: false, reason: 'ad_error' },
              },
              replyOrigin,
            )
          })
        break
      }
    }
  }

  win?.addEventListener('message', onMessage)

  return {
    allowedOrigins: normalizedOrigins,
    setPaused(paused) {
      return postToChild({
        channel: PORTAL_IFRAME_CHANNEL,
        type: 'set_paused',
        paused: Boolean(paused),
      })
    },
    setMuted(muted) {
      return postToChild({
        channel: PORTAL_IFRAME_CHANNEL,
        type: 'set_muted',
        muted: Boolean(muted),
      })
    },
    sendAdResult(result, requestId) {
      return postToChild({
        channel: PORTAL_IFRAME_CHANNEL,
        type: 'ad_result',
        ...(requestId ? { requestId } : {}),
        result,
      })
    },
    dispose() {
      if (disposed) return
      disposed = true
      win?.removeEventListener('message', onMessage)
    },
  }
}
