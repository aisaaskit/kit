import { useEffect, useRef, useState } from 'react'
import gamesCatalog from '../../../content/games.json'
import { RelatedLinks } from '../components/RelatedLinks'
import {
  attachPortalGameIframe,
  bindPortalGameLifecycle,
  type PortalIframeHost,
} from '../lib/game-sdk'
import { getPlayNextGames, type PortalCatalog } from '../lib/portal'
import { tracker } from '../lib/tracker'

const catalog = gamesCatalog as PortalCatalog

interface GameRuntimeState {
  ready: boolean
  paused: boolean
  audioMuted: boolean
  moves: number
  score: number
  lastAction: string
}

function drawPlayableCanvas(
  canvas: HTMLCanvasElement | null,
  slug: string,
  title: string,
  moves: number,
  score: number,
  paused: boolean,
): void {
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const { width, height } = canvas
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, width, height)

  ctx.fillStyle = '#e2e8f0'
  ctx.font = 'bold 28px ui-sans-serif, system-ui, sans-serif'
  ctx.fillText(title, 40, 56)
  ctx.fillStyle = '#94a3b8'
  ctx.font = '18px ui-sans-serif, system-ui, sans-serif'
  ctx.fillText(`Moves: ${moves}   Score: ${score}${paused ? '   [PAUSED]' : ''}`, 40, 90)

  if (slug === 'water-sort-alchemy') {
    const palette = ['#38bdf8', '#f59e0b', '#a855f7', '#10b981']
    for (let tube = 0; tube < 5; tube++) {
      const x = 140 + tube * 145
      const y = 160
      ctx.strokeStyle = '#cbd5e1'
      ctx.lineWidth = 4
      ctx.strokeRect(x, y, 88, 340)
      const layers = tube === 4 ? (moves % 2 === 1 ? 1 : 0) : 3
      for (let layer = 0; layer < layers; layer++) {
        ctx.fillStyle = palette[(tube + layer + moves) % palette.length]
        ctx.fillRect(x + 6, y + 334 - (layer + 1) * 76, 76, 70)
      }
    }
  } else if (slug === 'rune-blocks') {
    const cell = 52
    const ox = 272
    const oy = 140
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const filled = (r + c + moves) % 5 === 0 || (moves > 0 && r === moves % 8 && c === (moves * 2) % 8)
        ctx.fillStyle = filled ? '#6366f1' : '#1e293b'
        ctx.fillRect(ox + c * cell, oy + r * cell, cell - 4, cell - 4)
      }
    }
  } else {
    const cell = 104
    const ox = 272
    const oy = 140
    const values = [2, 4, 8, 16, 32, 64]
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        const idx = r * 4 + c
        const active = idx === moves % 16 || idx === (moves + 5) % 16 || idx === (moves * 3 + 2) % 16
        ctx.fillStyle = active ? '#0ea5e9' : '#1e293b'
        ctx.fillRect(ox + c * cell, oy + r * cell, cell - 8, cell - 8)
        if (active) {
          const val = values[(moves + idx) % values.length]
          ctx.fillStyle = '#ffffff'
          ctx.font = 'bold 28px ui-sans-serif, system-ui, sans-serif'
          ctx.fillText(String(val), ox + c * cell + 34, oy + r * cell + 58)
        }
      }
    }
  }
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
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const iframeHostRef = useRef<PortalIframeHost | null>(null)
  const [ready, setReady] = useState(false)
  const [paused, setPaused] = useState(false)
  const [moves, setMoves] = useState(0)
  const [score, setScore] = useState(0)
  const [lastAction, setLastAction] = useState('none')
  const stateRef = useRef<GameRuntimeState>({
    ready: false,
    paused: false,
    audioMuted: false,
    moves: 0,
    score: 0,
    lastAction: 'none',
  })

  const publishRuntimeState = (next: GameRuntimeState) => {
    stateRef.current = next
    if (typeof window !== 'undefined') {
      ;(window as unknown as Record<string, unknown>).__AISAAS_GAME_STATE__ = next
    }
  }

  const syncPaused = (nextPaused: boolean) => {
    publishRuntimeState({
      ...stateRef.current,
      paused: nextPaused,
      audioMuted: nextPaused,
    })
    iframeHostRef.current?.setPaused(nextPaused)
    iframeHostRef.current?.setMuted(nextPaused)
    setPaused(nextPaused)
  }

  const applyInput = (action: string) => {
    if (!stateRef.current.ready || stateRef.current.paused) return
    const nextMoves = stateRef.current.moves + 1
    const nextScore = stateRef.current.score + 10
    publishRuntimeState({
      ...stateRef.current,
      moves: nextMoves,
      score: nextScore,
      lastAction: action,
    })
    setMoves(nextMoves)
    setScore(nextScore)
    setLastAction(action)
  }

  const resetGame = () => {
    publishRuntimeState({
      ...stateRef.current,
      paused: false,
      audioMuted: false,
      moves: 0,
      score: 0,
      lastAction: 'reset',
    })
    setPaused(false)
    setMoves(0)
    setScore(0)
    setLastAction('reset')
  }

  useEffect(() => {
    if (!game) return
    drawPlayableCanvas(canvasRef.current, game.slug, game.title, moves, score, paused)
  }, [game, moves, score, paused, ready])

  useEffect(() => {
    if (!game) return
    const loadStartMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const state: GameRuntimeState = {
      ready: false,
      paused: false,
      audioMuted: false,
      moves: 0,
      score: 0,
      lastAction: 'none',
    }
    publishRuntimeState(state)
    setReady(false)
    setPaused(false)
    setMoves(0)
    setScore(0)
    setLastAction('none')

    const isInteractiveElement = (target: EventTarget | null, selector: string): boolean => {
      if (!target || typeof target !== 'object') return false
      const el = target as {
        tagName?: string
        isContentEditable?: boolean
        closest?: (s: string) => unknown
      }
      if (el.isContentEditable) return true
      const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : ''
      if (selector.split(',').some((s) => s.trim() === tag)) return true
      return typeof el.closest === 'function' && Boolean(el.closest(selector))
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' || e.code === 'Enter') {
        if (isInteractiveElement(e.target, 'button, a, input, textarea, select')) return
        if (e.code === 'Space') e.preventDefault()
        applyInput(e.code)
      } else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
        if (isInteractiveElement(e.target, 'input, textarea, select')) return
        e.preventDefault()
        applyInput(e.code)
      }
    }
    const onBlur = () => syncPaused(true)
    const onVis = () => {
      if (document.hidden) syncPaused(true)
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVis)
    const lifecycle = bindPortalGameLifecycle({
      onPause: () => syncPaused(true),
    })

    if (game.iframeUrl && typeof window !== 'undefined') {
      const fallbackOrigin = (() => {
        try {
          return new URL(game.iframeUrl, window.location.origin).origin
        } catch {
          return window.location.origin
        }
      })()
      const allowedOrigins =
        game.iframeAllowedOrigins && game.iframeAllowedOrigins.length > 0
          ? game.iframeAllowedOrigins
          : [fallbackOrigin]
      iframeHostRef.current = attachPortalGameIframe({
        iframe: () => iframeRef.current,
        allowedOrigins,
        onScore: ({ score: nextScore, moves: nextMoves }) => {
          setScore(nextScore)
          if (typeof nextMoves === 'number') setMoves(nextMoves)
          publishRuntimeState({
            ...stateRef.current,
            score: nextScore,
            ...(typeof nextMoves === 'number' ? { moves: nextMoves } : {}),
          })
        },
        onRequestAd: ({ adType, placement }) =>
          adType === 'rewarded'
            ? lifecycle.bridge.showRewardedVideo(placement || `${game.slug}_rewarded`)
            : lifecycle.bridge.showInterstitial(placement || `${game.slug}_interstitial`),
      })
    }

    const raf = requestAnimationFrame(() => {
      publishRuntimeState({ ...stateRef.current, ready: true })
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
      iframeHostRef.current?.dispose()
      iframeHostRef.current = null
      lifecycle.unbind()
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
      data-game-moves={String(moves)}
      data-game-score={String(score)}
      data-last-action={lastAction}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 text-2xl font-bold text-slate-950">Play {game.title}</h1>
        <div className="flex items-center gap-3 text-sm text-slate-700" role="status" aria-live="polite">
          <span>
            Moves: <strong data-game-hud="moves">{moves}</strong>
          </span>
          <span>
            Score: <strong data-game-hud="score">{score}</strong>
          </span>
          <button
            id="reset-btn"
            type="button"
            onClick={resetGame}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-50 cursor-pointer"
          >
            Reset
          </button>
        </div>
      </div>
      <div
        className="canvas-stage relative flex items-center justify-center rounded-xl border border-slate-200 bg-slate-950/95 p-4 [contain:layout_style]"
        style={{ minHeight: '70vh' }}
      >
        {game.iframeUrl ? (
          <iframe
            ref={iframeRef}
            id="game-iframe"
            src={game.iframeUrl}
            title={game.title}
            className="h-[66vh] w-full max-w-full rounded-lg border-0 bg-slate-900"
            allow="autoplay; fullscreen"
          />
        ) : (
          <canvas
            ref={canvasRef}
            id="game-canvas"
            width={960}
            height={640}
            tabIndex={0}
            aria-label={game.title}
            onClick={() => applyInput('pointer')}
            className="max-h-[66vh] max-w-full rounded-lg bg-slate-900 cursor-pointer"
          />
        )}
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
      <section aria-labelledby="how-to-play" className="mt-6 text-slate-700">
        <h2 id="how-to-play" className="m-0 mb-2 text-lg font-semibold text-slate-950">
          How to play {game.title}
        </h2>
        <p className="m-0 mb-2">{game.summary}</p>
        <p className="m-0 mb-2">
          <strong>Strategy:</strong> {game.tldr}
        </p>
        <ul className="m-0 list-disc pl-5">
          <li>
            Controls: {game.metrics.controls}. Difficulty: {game.metrics.difficulty}.
          </li>
          <li>
            The game pauses automatically when you switch tabs or leave the window; press Resume Game
            to continue where you left off.
          </li>
        </ul>
      </section>
      <div data-site-shell="play-next" className="mt-6">
        <a href={`/games/${game.slug}/`} className="font-semibold text-indigo-700 hover:underline">
          Strategy Guide
        </a>
        <RelatedLinks heading="Next Game" games={playNextGames} />
      </div>
    </div>
  )
}
