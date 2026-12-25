import gamesCatalog from '../../../content/games.json'
import { AnswerCard } from '../components/AnswerCard'
import { ComparisonTable } from '../components/ComparisonTable'
import { FaqAccordion } from '../components/FaqAccordion'
import { RelatedLinks } from '../components/RelatedLinks'
import { ResponsivePicture } from '../components/ResponsivePicture'
import { ResultSpacer } from '../components/ResultSpacer'
import { HOME_FAQS } from '../data/home'
import type { PortalCatalog } from '../lib/portal'

const catalog = gamesCatalog as PortalCatalog

export function HomePage() {
  const activeGames = catalog.games.filter((g) => !g.archived && !g.kids)
  const featuredGame = activeGames.find((g) => g.featured) ?? activeGames[0]

  return (
    <article>
      <h1 className="m-0 mb-3 text-3xl font-bold tracking-tight text-slate-950 sm:text-4xl">
        {catalog.site_name}: Free Browser Puzzle Games &amp; Solvers
      </h1>
      <p className="m-0 text-slate-600">
        Explore curated HTML5 logic and strategy puzzles paired with instant step-by-step solvers.
        Every game launches right in your browser with no download, no account required, and clean
        desktop and mobile layouts.
      </p>

      {featuredGame && (
        <ResponsivePicture
          src={featuredGame.cover.fallback}
          avifSrcset={featuredGame.cover.avif}
          webpSrcset={featuredGame.cover.webp}
          alt={featuredGame.cover.alt}
          width={featuredGame.cover.width}
          height={featuredGame.cover.height}
          priority={true}
        />
      )}

      <ResultSpacer id="featured-games-slot" label="Featured puzzle games" minHeightPx={180}>
        <ul className="m-0 list-disc space-y-2 pl-5 text-sm">
          {activeGames.map((game) => (
            <li key={game.slug}>
              <a href={`/games/${game.slug}/`} className="font-semibold text-indigo-700 hover:underline">
                {game.title}
              </a>
              {' — '}
              <span className="text-slate-700">{game.summary}</span>{' '}
              <a
                href={`/games/${game.slug}/play/`}
                data-track="game_started"
                className="font-semibold text-indigo-700 hover:underline"
              >
                Play Now
              </a>
              {game.solverSlug && (
                <>
                  {' · '}
                  <a
                    href={`/tools/${game.solverSlug}/`}
                    className="text-slate-700 hover:underline"
                  >
                    Open Solver
                  </a>
                </>
              )}
            </li>
          ))}
        </ul>
      </ResultSpacer>

      <AnswerCard
        heading="Why Play Here (TL;DR)"
        summary="Every game combines a fast full-viewport HTML5 canvas with a dedicated strategy guide and instant constraint solver so you can learn patterns, unstick tough boards, and jump directly into the next puzzle."
        ctaHref={featuredGame ? `/games/${featuredGame.slug}/play/` : '/games/'}
        ctaLabel={featuredGame ? `Play ${featuredGame.title}` : 'Browse Games'}
        trackEvent="game_started"
      />

      <ComparisonTable
        caption="Featured Games Overview"
        rows={activeGames.map((game) => ({
          label: game.title,
          value: `${game.genre} · ${game.metrics.difficulty} · ${game.metrics.controls}`,
        }))}
      />

      <FaqAccordion items={HOME_FAQS} emitJsonLd={false} />
      <RelatedLinks heading="Play Next" games={activeGames} />
    </article>
  )
}
