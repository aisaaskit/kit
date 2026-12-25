import { z } from 'zod'
import gamesCatalog from '../content/games.json' with { type: 'json' }

export interface TrackingEventDef<T extends z.ZodTypeAny = z.ZodTypeAny> {
  source: 'client' | 'server' | 'both'
  passive: boolean
  properties: T
  destinations: ReadonlyArray<'first_party' | 'ga4'>
}

export function defineTracking<
  TEvents extends Record<string, TrackingEventDef>,
>(config: {
  entities?: {
    registry: string
    items: Record<string, { version: string; kind: string }>
  }
  events: TEvents
}) {
  return config
}

const entityItems = Object.fromEntries(
  gamesCatalog.games.map((g) => [g.slug, { version: g.version, kind: 'game' }]),
)

const gameSlugValues = gamesCatalog.games.map((g) => g.slug) as [string, ...string[]]

/**
 * Single declarative tracking source of truth synced with content/games.json.
 * Aligned with Dashboard `game_portal` schema (`page_view`, `game_loaded`, `game_started`, `game_completed`)
 * plus Solver-to-Game Funnel events (Architecture Section 3.5).
 */
export const tracking = defineTracking({
  entities: {
    registry: './content/games.json',
    items: entityItems,
  },
  events: {
    page_view: {
      source: 'client',
      passive: true,
      properties: z.object({}).passthrough(),
      destinations: ['first_party'],
    },
    game_loaded: {
      source: 'client',
      passive: true,
      properties: z.object({
        game_slug: z.enum(gameSlugValues),
        game_version: z.string(),
        load_ms: z.number().int().nonnegative(),
      }),
      destinations: ['first_party'],
    },
    game_ready: {
      source: 'client',
      passive: true,
      properties: z.object({
        game_slug: z.enum(gameSlugValues),
        game_version: z.string().optional(),
        ready_ms: z.number().int().nonnegative().optional(),
      }).passthrough(),
      destinations: ['first_party'],
    },
    game_started: {
      source: 'client',
      passive: false,
      properties: z.object({
        game_slug: z.enum(gameSlugValues),
        game_version: z.string(),
        entry_source: z.enum(['guide', 'solver_nudge', 'play_next', 'direct']),
      }),
      destinations: ['first_party', 'ga4'],
    },
    game_completed: {
      source: 'client',
      passive: false,
      properties: z.object({
        game_slug: z.enum(gameSlugValues),
        score: z.number().nonnegative(),
        duration_ms: z.number().int().nonnegative(),
      }),
      destinations: ['first_party', 'ga4'],
    },
    run_lost: {
      source: 'client',
      passive: false,
      properties: z.object({
        game_slug: z.enum(gameSlugValues),
        score: z.number().nonnegative(),
        duration_ms: z.number().int().nonnegative(),
      }),
      destinations: ['first_party'],
    },
    play_next: {
      source: 'client',
      passive: false,
      properties: z.object({
        from_slug: z.enum(gameSlugValues),
        to_slug: z.enum(gameSlugValues),
      }),
      destinations: ['first_party', 'ga4'],
    },
    ad_slot: {
      source: 'client',
      passive: true,
      properties: z.object({
        slot_id: z.string().min(1),
        stage: z.enum(['rendered', 'loaded', 'filled', 'failed']),
      }),
      destinations: ['first_party'],
    },
    solver_attempt: {
      source: 'client',
      passive: false,
      properties: z.object({
        solver_slug: z.string().min(1),
        game_slug: z.enum(gameSlugValues),
      }),
      destinations: ['first_party'],
    },
    solver_result: {
      source: 'client',
      passive: false,
      properties: z.object({
        solver_slug: z.string().min(1),
        outcome: z.enum(['solved', 'sorted', 'recommended', 'unsolvable']),
        duration_ms: z.number().int().nonnegative(),
      }),
      destinations: ['first_party', 'ga4'],
    },
    solver_to_game: {
      source: 'client',
      passive: false,
      properties: z.object({
        solver_slug: z.string().min(1),
        game_slug: z.enum(gameSlugValues),
      }),
      destinations: ['first_party', 'ga4'],
    },
  },
})

export type TrackingEventName = keyof typeof tracking.events

export const ALLOWED_TRACKING_EVENTS = new Set<string>(Object.keys(tracking.events))
