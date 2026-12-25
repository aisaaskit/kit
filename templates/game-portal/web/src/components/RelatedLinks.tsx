import type { PortalGameEntry } from '../lib/portal'

export interface RelatedLinksProps {
  heading?: string
  games: readonly PortalGameEntry[]
}

export function RelatedLinks({ heading = 'Play Next', games }: RelatedLinksProps) {
  return (
    <section data-geo-block="related-links" className="mt-8">
      <h2 className="m-0 mb-3 text-xl font-semibold text-slate-900">{heading}</h2>
      <nav aria-label={heading}>
        <ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-3">
          {games.map((game) => (
            <li key={game.slug}>
              <a
                href={`/games/${game.slug}/`}
                className="flex flex-col gap-1 rounded-lg border border-slate-200 bg-white p-4 text-slate-900 no-underline hover:border-indigo-500"
              >
                <strong className="text-sm font-semibold">{game.title}</strong>
                <span className="text-xs text-slate-600">{game.genre}</span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </section>
  )
}
