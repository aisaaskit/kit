import gamesCatalog from '../../../content/games.json'
import type { PortalCatalog } from '../lib/portal'

const catalog = gamesCatalog as PortalCatalog

export function ToolsIndexPage() {
  const solverGames = catalog.games.filter(
    (g) => !g.archived && !g.kids && Boolean(g.solverSlug),
  )

  return (
    <article>
      <h1 className="m-0 mb-3 text-3xl font-bold tracking-tight text-slate-950">
        Interactive Puzzle Solvers
      </h1>
      <p className="m-0 mb-6 text-slate-600">
        Use our browser-based constraint solvers to check a tough board state, study logical
        deduction steps, and launch a fresh playable game board right after solving.
      </p>
      <ul className="m-0 grid list-none grid-cols-1 gap-4 p-0 sm:grid-cols-2">
        {solverGames.map((game) => (
          <li
            key={game.solverSlug}
            className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
          >
            <h2 className="m-0 mb-1.5 text-lg font-semibold">
              <a
                href={`/tools/${game.solverSlug}/`}
                className="text-slate-950 no-underline hover:text-indigo-700"
              >
                {game.solverTitle ?? `${game.title} Solver`}
              </a>
            </h2>
            <p className="m-0 mb-3 text-sm text-slate-600">
              {game.solverSummary ?? game.summary}
            </p>
            <a
              href={`/games/${game.slug}/play/`}
              data-track="solver_to_game"
              className="text-sm font-semibold text-indigo-700 hover:underline"
            >
              Play {game.title}
            </a>
          </li>
        ))}
      </ul>
    </article>
  )
}
