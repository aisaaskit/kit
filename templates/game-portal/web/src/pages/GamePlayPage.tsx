import { useEffect, useRef, useState } from 'react'
import gamesCatalog from '../../../content/games.json'
import { RelatedLinks } from '../components/RelatedLinks'
import { getPlayNextGames, type PortalCatalog } from '../lib/portal'
import { tracker } from '../lib/tracker'

const catalog = gamesCatalog as PortalCatalog

interface GameRuntimeState {
  ready: boolean
  paused: boolean
  audioMuted: boolean
}

function resolveEntrySource(slug: string): 'guide' | 'solver_nudge' | 'play_next' | 'direct' {
  if (typeof window === 'undefined') return 'direct'
  try {
    const fromParam = new URLSearchParams(window.location.search).get('from')
    if (
      fromParam === 'guide' ||
      fromParam === 'solver_nudge' ||
      fromParam === 'play_next' ||
      fromParam === 'direct'
    ) {
      return fromParam
    }
    const ref = typeof document !== 'undefined' ? document.referrer : ''
    if (ref) {
      const refPath = new URL(ref).pathname.replace(/\/+$/, '')
      if (refPath.startsWith('/tools/')) return 'solver_nudge'
      if (refPath === `/games/${slug}`) return 'guide'
      if (/^\/games\/[^/]+\/play$/.test(refPath)) return 'play_next'
    }
  } catch {
    // Ignore malformed referrer
  }
  return 'direct'
}

export function GamePlayPage({ slug }: { slug: string }) {
  const game = catalog.games.find((g) => g.slug === slug && !g.archived)
  const [ready, setReady] = useState(false)
  const [paused, setPaused] = useState(false)
  const stateRef = useRef<GameRuntimeState>({ ready: false, paused: false, audioMuted: false })

  const syncPaused = (nextPaused: boolean) => {
    stateRef.current.paused = nextPaused
    stateRef.current.audioMuted = nextPaused
    if (typeof window !== 'undefined') {
      ;(window as unknown as Record<string, unknown>).__AISAAS_GAME_STATE__ = stateRef.current
    }
    setPaused(nextPaused)
  }

  useEffect(() => {
    if (!game) return
    const loadStartMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const state: GameRuntimeState = { ready: false, paused: false, audioMuted: false }
    stateRef.current = state
    ;(window as unknown as Record<string, unknown>).__AISAAS_GAME_STATE__ = state
    setReady(false)
    setPaused(false)

    const onKeyDown = (e: KeyboardEvent) => {
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
        e.preventDefault()
      }
    }
    const onBlur = () => syncPaused(true)
    const onVis = () => {
      if (document.hidden) syncPaused(true)
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVis)

    const raf = requestAnimationFrame(() => {
      state.ready = true
      setReady(true)
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
      const loadMs = Math.max(0, Math.round(nowMs - loadStartMs))
      tracker.track('game_loaded', {
        game_slug: game.slug,
        game_version: game.version,
        load_ms: loadMs,
      })
      tracker.track('game_started', {
        game_slug: game.slug,
        game_version: game.version,
        entry_source: resolveEntrySource(game.slug),
      })
      window.dispatchEvent(new CustomEvent('aisaas:game_ready'))
      window.dispatchEvent(new CustomEvent('aisaas:game_loaded'))
    })

    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [game])

  if (!game) {
    return (
      <article>
        <h1 className="m-0 mb-2 text-2xl font-bold">Game not found</h1>
        <a href="/games/" className="text-indigo-700 hover:underline">
          Browse all games
        </a>
      </article>
    )
  }

  const playNextGames = getPlayNextGames(catalog, game.slug)

  return (
    <div
      className="play-stage"
      data-game-slug={game.slug}
      data-game-version={game.version}
      data-game-ready={ready ? 'true' : 'false'}
      data-game-paused={String(paused)}
      data-audio-muted={String(paused)}
    >
      <h1 className="m-0 mb-4 text-2xl font-bold text-slate-950">Play {game.title}</h1>
      <div
        className="canvas-stage relative flex items-center justify-center rounded-xl border border-slate-200 bg-slate-950/95 p-4 [contain:layout_style]"
        style={{ minHeight: '70vh' }}
      >
        <canvas
          id="game-canvas"
          width={960}
          height={640}
          aria-label={game.title}
          className="max-h-[66vh] max-w-full rounded-lg bg-slate-900"
        />
        {paused && (
          <button
            id="resume-btn"
            type="button"
            onClick={() => syncPaused(false)}
            className="absolute rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white cursor-pointer"
          >
            Resume Game
          </button>
        )}
      </div>
      <div data-site-shell="play-next" className="mt-6">
        <a href={`/games/${game.slug}/`} className="font-semibold text-indigo-700 hover:underline">
          Strategy Guide
        </a>
        <RelatedLinks heading="Next Game" games={playNextGames} />
      </div>
    </div>
  )
}
