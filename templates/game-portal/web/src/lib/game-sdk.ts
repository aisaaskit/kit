import {
  generateAdSnippet,
  type AdSnippetConfig,
  type GeneratedAdSnippet,
} from '@aisaaskit/game-sdk/ads'
import {
  GameBridge,
  createPortalIframeHost,
  detectRuntimeHost,
  type GameBridgeOptions,
  type LifecycleHandlers,
  type PortalIframeHost,
  type PortalIframeHostOptions,
} from '@aisaaskit/game-sdk/bridge'
import { AdProviderSchema, type AdProvider } from '@aisaaskit/game-sdk/types'
import type { PortalCatalog, PortalGameEntry } from './portal.js'

export {
  GameBridge,
  createPortalIframeHost,
  detectRuntimeHost,
  generateAdSnippet,
  type AdProvider,
  type AdSnippetConfig,
  type GameBridgeOptions,
  type GeneratedAdSnippet,
  type LifecycleHandlers,
  type PortalIframeHost,
  type PortalIframeHostOptions,
}

export function buildPortalAdSnippet(
  catalog: Pick<PortalCatalog, 'ad_provider'>,
  game?: Pick<PortalGameEntry, 'kids'>,
  options: {
    publisherId?: string
    slotId?: string
    gpcEnabled?: boolean
    isQaTraffic?: boolean
  } = {},
): GeneratedAdSnippet {
  const parsedProvider = AdProviderSchema.safeParse(catalog.ad_provider)
  const adProvider: AdProvider = parsedProvider.success ? parsedProvider.data : 'none'
  return generateAdSnippet({
    adProvider,
    publisherId: options.publisherId,
    slotId: options.slotId,
    isKidsOrSchoolPage: Boolean(game?.kids),
    gpcEnabled: options.gpcEnabled,
    isQaTraffic: options.isQaTraffic,
  })
}

export function bindPortalGameLifecycle(
  handlers: LifecycleHandlers,
  options?: GameBridgeOptions,
): { bridge: GameBridge; unbind: () => void } {
  const bridge = new GameBridge(options)
  const detach = bridge.bindLifecycle(handlers)
  return {
    bridge,
    unbind: () => {
      detach()
      bridge.dispose()
    },
  }
}

export function attachPortalGameIframe(options: PortalIframeHostOptions): PortalIframeHost {
  return createPortalIframeHost(options)
}
