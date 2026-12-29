import { z } from 'zod'

export const GameEngineSchema = z.enum(['html5', 'cocos', 'phaser'])
export type GameEngine = z.infer<typeof GameEngineSchema>

export const BuildTargetSchema = z.enum(['web', 'wx', 'tt', 'xhs'])
export type BuildTarget = z.infer<typeof BuildTargetSchema>

export const DistributionChannelSchema = z.enum([
  'playgama',
  'crazygames',
  'gd',
  'poki',
  'itch',
  'y8',
  'kongregate',
  'wx',
  'tt',
  'xhs',
])
export type DistributionChannel = z.infer<typeof DistributionChannelSchema>

export const PolicyChannelSchema = z.enum([
  'wx',
  'tt',
  'xhs',
  'playgama',
  'crazygames',
  'gd',
  'y8',
  'kongregate',
  'itch',
  'poki',
  'adsense',
])
export type PolicyChannel = z.infer<typeof PolicyChannelSchema>

export const MiniGameChannelSchema = z.enum(['wx', 'tt', 'xhs'])
export type MiniGameChannel = z.infer<typeof MiniGameChannelSchema>

export const AdProviderSchema = z.enum([
  'adsense',
  'h5_ads',
  'portal_interstitial',
  'minigame_rewarded',
  'none',
])
export type AdProvider = z.infer<typeof AdProviderSchema>

export const RuntimeHostSchema = z.enum([
  'tt',
  'xhs',
  'wx',
  'playgama',
  'poki',
  'cg',
  'gd',
  'web',
  'headless',
])
export type RuntimeHost = z.infer<typeof RuntimeHostSchema>

export const GameOrientationSchema = z.enum(['portrait', 'landscape', 'responsive'])
export type GameOrientation = z.infer<typeof GameOrientationSchema>

export const GameRegistryEntrySchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  title: z.string().min(1),
  version: z.string().min(1).default('1.0.0'),
  engine: GameEngineSchema,
  orientation: GameOrientationSchema.default('responsive'),
  featured: z.boolean().default(false),
  kids: z.boolean().default(false),
  archived: z.boolean().default(false),
  solverSlug: z.string().optional(),
  playNext: z.array(z.string()).default([]),
  channels: z.array(DistributionChannelSchema).default([]),
})
export type GameRegistryEntry = z.infer<typeof GameRegistryEntrySchema>

export const GameCatalogSchema = z.object({
  schema_version: z.literal(1).default(1),
  site_name: z.string().min(1),
  games: z.array(GameRegistryEntrySchema),
})
export type GameCatalog = z.infer<typeof GameCatalogSchema>

export function isMiniGameChannel(channel: string): channel is MiniGameChannel {
  return channel === 'wx' || channel === 'tt' || channel === 'xhs'
}
