import gamesCatalog from '../../../content/games.json'
import type { PortalCatalog } from '../lib/portal'

const catalog = gamesCatalog as PortalCatalog

export function GamesIndexPage() {
  const activeGames = catalog.games.filter((g) => !g.archived && !g.kids)

  return (
    <article>
      <h1 className="m-0 mb-3 text-3xl font-bold tracking-tight text-slate-950">
        All Puzzle Games
      </h1>
      <p className="m-0 mb-6 text-slate-600">
        Choose any puzzle below to read its strategy guide, inspect its companion solver, or launch
        full-viewport gameplay immediately with zero login wall.
      </p>
      <ul className="m-0 grid list-none grid-cols-1 gap-4 p-0 sm:grid-cols-2">
        {activeGames.map((game) => (
          <li
            key={game.slug}
            className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
          >
            <h2 className="m-0 mb-1.5 text-lg font-semibold">
              <a href={`/games/${game.slug}/`} className="text-slate-950 no-underline hover:text-indigo-700">
                {game.title}
              </a>
            </h2>
            <p className="m-0 mb-3 text-sm text-slate-600">{game.summary}</p>
            <p className="m-0 text-sm">
              <a
                href={`/games/${game.slug}/play/`}
                data-track="game_started"
                className="font-semibold text-indigo-700 hover:underline"
              >
                Play {game.title}
              </a>
              {game.solverSlug && (
                <>
                  {' · '}
                  <a
                    href={`/tools/${game.solverSlug}/`}
                    className="text-slate-700 hover:underline"
                  >
                    {game.solverTitle ?? `${game.title} Solver`}
                  </a>
                </>
              )}
            </p>
          </li>
        ))}
      </ul>
    </article>
  )
}
