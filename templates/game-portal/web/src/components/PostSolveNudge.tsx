import { tracker } from '../lib/tracker'

export interface PostSolveNudgeProps {
  gameSlug: string
  gameTitle: string
  solverSlug: string
}

export function PostSolveNudge({ gameSlug, gameTitle, solverSlug }: PostSolveNudgeProps) {
  const handlePlayClick = () => {
    tracker.track('solver_to_game', {
      solver_slug: solverSlug,
      game_slug: gameSlug,
    })
    void tracker.flush({ useBeacon: true })
  }

  return (
    <aside
      data-post-solve-nudge={solverSlug}
      className="mt-6 rounded-xl border border-indigo-200 bg-indigo-50 p-5"
    >
      <h2 className="m-0 mb-1 text-lg font-semibold text-slate-900">
        Practice {gameTitle} Live
      </h2>
      <p className="m-0 mb-3 text-sm text-slate-700">
        Put these deduction steps to work immediately on a fresh playable board.
      </p>
      <a
        href={`/games/${gameSlug}/play/`}
        data-track="solver_to_game"
        onClick={handlePlayClick}
        className="inline-flex items-center rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white no-underline hover:bg-indigo-700"
      >
        Play {gameTitle} Now
      </a>
    </aside>
  )
}
