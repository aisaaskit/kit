import type {
  AdSnippetConfig,
  GeneratedAdSnippet,
} from '@aisaaskit/game-sdk/ads'
import type {
  GameBridge,
  GameBridgeOptions,
  LifecycleHandlers,
  PortalIframeHost,
  PortalIframeHostOptions,
} from '@aisaaskit/game-sdk/bridge'
import type { AdProvider } from '@aisaaskit/game-sdk/types'
import {
  buildBreadcrumbListJsonLd,
  buildFaqPageJsonLd,
  buildHowToJsonLd,
  buildPageHeadMeta as buildKitPageHeadMeta,
  buildWebApplicationJsonLd,
  type FaqItem,
  type PageIndexTier,
} from '@aisaaskit/kit/seo'

export {
  buildBreadcrumbListJsonLd,
  buildFaqPageJsonLd,
  buildHowToJsonLd,
  buildWebApplicationJsonLd,
  type AdProvider,
  type AdSnippetConfig,
  type FaqItem,
  type GameBridge,
  type GameBridgeOptions,
  type GeneratedAdSnippet,
  type LifecycleHandlers,
  type PortalIframeHost,
  type PortalIframeHostOptions,
}

export type TargetEnv = 'local' | 'sandbox' | 'production'
export type IndexTier = 'indexable' | 'thin_play' | 'business_noindex'

export const DEFAULT_INDEXABLE_ROBOTS =
  'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1'

export interface PageHeadMeta {
  title: string
  description: string
  canonical: string
  robots: string
}

export interface PortalGameEntry {
  slug: string
  title: string
  version: string
  engine: 'html5' | 'cocos' | 'phaser'
  orientation: 'portrait' | 'landscape' | 'responsive'
  featured: boolean
  kids: boolean
  archived: boolean
  genre: string
  summary: string
  tldr: string
  cover: {
    avif?: string
    webp?: string
    fallback: string
    width: number
    height: number
    alt: string
  }
  metrics: {
    avgSessionMinutes: number
    difficulty: string
    offlineReady: string
    controls: string
  }
  solverSlug?: string
  solverTitle?: string
  solverSummary?: string
  iframeUrl?: string
  iframeAllowedOrigins?: string[]
  playNext: string[]
  channels: string[]
  faqs: FaqItem[]
}

export interface PortalCatalog {
  schema_version: 1
  site_name: string
  brand_suffix: string
  ad_provider: string
  games: PortalGameEntry[]
}

export type InfoSection = 'about' | 'privacy' | 'terms' | 'contact'

export function clampTitle(rawTitle: string, brandSuffix = ''): string {
  const full = `${rawTitle}${brandSuffix}`
  if (full.length <= 60) return full
  if (rawTitle.length <= 60) return rawTitle
  return `${rawTitle.slice(0, 57).trimEnd()}...`
}

export function resolveTargetEnv(explicitEnv?: string): TargetEnv {
  if (typeof explicitEnv === 'string') {
    const normalized = explicitEnv.trim().toLowerCase()
    if (normalized === 'local' || normalized === 'sandbox' || normalized === 'production') {
      return normalized
    }
    return 'local'
  }
  const procEnv = typeof process !== 'undefined' ? process.env : undefined
  const metaEnv =
    typeof import.meta !== 'undefined'
      ? (import.meta as { env?: Record<string, string | undefined> }).env
      : undefined
  const rawNoindex = (procEnv?.ROBOTS_NOINDEX ?? metaEnv?.ROBOTS_NOINDEX)?.trim().toLowerCase()
  if (rawNoindex === 'true' || rawNoindex === '1') {
    return 'sandbox'
  }
  const rawEnv = (
    procEnv?.ENVIRONMENT ??
    procEnv?.AISAAS_ENV ??
    metaEnv?.ENVIRONMENT ??
    metaEnv?.AISAAS_ENV
  )
    ?.trim()
    .toLowerCase()
  if (rawEnv === 'local' || rawEnv === 'sandbox' || rawEnv === 'production') {
    return rawEnv
  }
  return 'local'
}

export async function resolvePortalAdSnippet(
  catalog: Pick<PortalCatalog, 'ad_provider'>,
  game?: Pick<PortalGameEntry, 'kids'>,
  options: {
    publisherId?: string
    slotId?: string
    gpcEnabled?: boolean
    isQaTraffic?: boolean
  } = {},
): Promise<GeneratedAdSnippet> {
  const [{ generateAdSnippet }, { AdProviderSchema }] = await Promise.all([
    import('@aisaaskit/game-sdk/ads'),
    import('@aisaaskit/game-sdk/types'),
  ])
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

export async function connectPortalIframeHost(
  options: PortalIframeHostOptions,
): Promise<PortalIframeHost> {
  const { createPortalIframeHost } = await import('@aisaaskit/game-sdk/bridge')
  return createPortalIframeHost(options)
}

export async function createPortalLifecycleBridge(
  handlers: LifecycleHandlers,
  options?: GameBridgeOptions,
): Promise<{ bridge: GameBridge; unbind: () => void }> {
  const { GameBridge } = await import('@aisaaskit/game-sdk/bridge')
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

export function normalizePortalRobots(
  robots: string,
  env: TargetEnv,
  indexTier: IndexTier,
): string {
  if (env !== 'production') {
    return 'noindex, nofollow'
  }
  const normalized = robots.trim()
  if (indexTier === 'indexable' && /^index\s*,\s*follow$/i.test(normalized)) {
    return DEFAULT_INDEXABLE_ROBOTS
  }
  return normalized
}

export function buildPageHeadMeta(opts: {
  title: string
  brandSuffix?: string
  description: string
  canonicalUrl: string
  env?: TargetEnv
  indexTier: IndexTier
}): PageHeadMeta {
  const env = opts.env ?? 'production'
  const mappedTier: PageIndexTier =
    opts.indexTier === 'business_noindex' ? 'private' : opts.indexTier
  const hasTemplateToken = /\{\{[A-Z0-9_]+\}\}/.test(opts.canonicalUrl)
  const kitMeta = buildKitPageHeadMeta({
    title: clampTitle(opts.title, opts.brandSuffix ?? ''),
    description: opts.description,
    canonicalUrl: hasTemplateToken
      ? opts.canonicalUrl.replace(/\{\{DOMAIN\}\}/g, 'example.invalid')
      : opts.canonicalUrl,
    env,
    indexTier: mappedTier,
  })
  return {
    title: kitMeta.title,
    description: kitMeta.description,
    canonical: hasTemplateToken ? opts.canonicalUrl : kitMeta.canonical,
    robots: normalizePortalRobots(kitMeta.robots, env, opts.indexTier),
  }
}

export function getPlayNextGames(
  catalog: PortalCatalog,
  slug: string,
): PortalGameEntry[] {
  const current = catalog.games.find((g) => g.slug === slug)
  if (!current) return []
  return current.playNext
    .map((nextSlug) => catalog.games.find((g) => g.slug === nextSlug && !g.archived && !g.kids))
    .filter((entry): entry is PortalGameEntry => Boolean(entry))
}

export function buildGuidePageMeta(
  catalog: PortalCatalog,
  game: PortalGameEntry,
  siteOrigin: string,
  env: TargetEnv = 'production',
): PageHeadMeta {
  return buildPageHeadMeta({
    title: `${game.title} — Guide & Play`,
    brandSuffix: catalog.brand_suffix,
    description: game.summary,
    canonicalUrl: `${siteOrigin}/games/${game.slug}/`,
    env,
    indexTier: 'indexable',
  })
}

export function buildPlayPageMeta(
  catalog: PortalCatalog,
  game: PortalGameEntry,
  siteOrigin: string,
  env: TargetEnv = 'production',
): PageHeadMeta {
  // Thin /games/<slug>/play/ page is explicitly `noindex, follow` in production!
  return buildPageHeadMeta({
    title: `Play ${game.title}`,
    brandSuffix: catalog.brand_suffix,
    description: `Play ${game.title} full-screen online.`,
    canonicalUrl: `${siteOrigin}/games/${game.slug}/play/`,
    env,
    indexTier: 'thin_play',
  })
}

export function buildSolverPageMeta(
  catalog: PortalCatalog,
  game: PortalGameEntry,
  siteOrigin: string,
  env: TargetEnv = 'production',
): PageHeadMeta {
  const solverSlug = game.solverSlug ?? `${game.slug}-solver`
  const solverTitle = game.solverTitle ?? `${game.title} Solver`
  return buildPageHeadMeta({
    title: solverTitle,
    brandSuffix: catalog.brand_suffix,
    description: game.solverSummary ?? game.summary,
    canonicalUrl: `${siteOrigin}/tools/${solverSlug}/`,
    env,
    indexTier: 'indexable',
  })
}

export function buildVideoGameJsonLd(
  game: PortalGameEntry,
  siteOrigin: string,
): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'VideoGame',
    name: game.title,
    url: `${siteOrigin}/games/${game.slug}/`,
    description: game.summary,
    genre: game.genre,
    playMode: 'SinglePlayer',
    applicationCategory: 'Game',
    operatingSystem: 'Any',
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
    },
  }
}

export function buildGuideJsonLdBundle(
  catalog: PortalCatalog,
  game: PortalGameEntry,
  siteOrigin: string,
): Record<string, unknown>[] {
  return [
    buildVideoGameJsonLd(game, siteOrigin),
    buildFaqPageJsonLd(game.faqs),
    buildBreadcrumbListJsonLd([
      { name: catalog.site_name, url: `${siteOrigin}/` },
      { name: 'Games', url: `${siteOrigin}/games/` },
      { name: game.title, url: `${siteOrigin}/games/${game.slug}/` },
    ]),
  ]
}

export function buildSolverJsonLdBundle(
  catalog: PortalCatalog,
  game: PortalGameEntry,
  siteOrigin: string,
): Record<string, unknown>[] {
  const solverSlug = game.solverSlug ?? `${game.slug}-solver`
  const solverTitle = game.solverTitle ?? `${game.title} Solver`
  return [
    buildWebApplicationJsonLd({
      name: solverTitle,
      url: `${siteOrigin}/tools/${solverSlug}/`,
      description: game.solverSummary ?? game.summary,
      applicationCategory: 'GameApplication',
    }),
    buildHowToJsonLd({
      name: `How to use ${solverTitle}`,
      description: game.solverSummary ?? game.summary,
      steps: [
        { name: 'Input board state', text: `Enter your current ${game.title} puzzle state.` },
        { name: 'Run solver', text: 'Click Solve to compute the optimal next moves with zero layout shift.' },
        { name: 'Practice in game', text: `Launch ${game.title} via the Play Nudge card to try the strategy live.` },
      ],
    }),
    buildFaqPageJsonLd(game.faqs),
    buildBreadcrumbListJsonLd([
      { name: catalog.site_name, url: `${siteOrigin}/` },
      { name: 'Solvers', url: `${siteOrigin}/tools/` },
      { name: solverTitle, url: `${siteOrigin}/tools/${solverSlug}/` },
    ]),
  ]
}
