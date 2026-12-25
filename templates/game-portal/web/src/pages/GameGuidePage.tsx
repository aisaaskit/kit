import gamesCatalog from '../../../content/games.json'
import { AnswerCard } from '../components/AnswerCard'
import { ComparisonTable } from '../components/ComparisonTable'
import { FaqAccordion } from '../components/FaqAccordion'
import { RelatedLinks } from '../components/RelatedLinks'
import { ResponsivePicture } from '../components/ResponsivePicture'
import { ResultSpacer } from '../components/ResultSpacer'
import { getPlayNextGames, type PortalCatalog } from '../lib/portal'

const catalog = gamesCatalog as PortalCatalog

export function GameGuidePage({ slug }: { slug: string }) {
  const game = catalog.games.find((g) => g.slug === slug && !g.archived)
  if (!game) {
    return (
      <article>
        <h1 className="m-0 mb-2 text-2xl font-bold">Game not found</h1>
        <p>
          <a href="/games/" className="text-indigo-700 hover:underline">
            Browse all games
          </a>
        </p>
      </article>
    )
  }

  const playNextGames = getPlayNextGames(catalog, game.slug)

  return (
    <article>
      <h1 className="m-0 mb-2 text-3xl font-bold tracking-tight text-slate-950">{game.title}</h1>
      <p className="m-0 text-slate-600">{game.summary}</p>

      <ResponsivePicture
        src={game.cover.fallback}
        avifSrcset={game.cover.avif}
        webpSrcset={game.cover.webp}
        alt={game.cover.alt}
        width={game.cover.width}
        height={game.cover.height}
        priority={true}
      />

      <ResultSpacer id="game-launch-slot" label={`${game.title} launch area`} minHeightPx={120}>
        <div className="flex flex-wrap gap-3">
          <a
            href={`/games/${game.slug}/play/`}
            data-track="game_started"
            className="inline-flex items-center rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white no-underline hover:bg-indigo-700"
          >
            Play {game.title} Fullscreen
          </a>
          {game.solverSlug && (
            <a
              href={`/tools/${game.solverSlug}/`}
              className="inline-flex items-center rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-900 no-underline hover:bg-slate-50"
            >
              Open {game.solverTitle ?? `${game.title} Solver`}
            </a>
          )}
        </div>
      </ResultSpacer>

      <AnswerCard
        heading={`How to Win at ${game.title} (TL;DR)`}
        summary={game.tldr}
        ctaHref={`/games/${game.slug}/play/`}
        ctaLabel={`Start ${game.title}`}
        trackEvent="game_started"
      />

      <ComparisonTable
        caption={`${game.title} Quick Specs`}
        rows={[
          { label: 'Genre', value: game.genre },
          { label: 'Average Session', value: `${game.metrics.avgSessionMinutes} minutes` },
          { label: 'Difficulty', value: game.metrics.difficulty },
          { label: 'Controls', value: game.metrics.controls },
          { label: 'Offline / Portal Ready', value: game.metrics.offlineReady },
        ]}
      />

      <FaqAccordion items={game.faqs} emitJsonLd={false} />
      <RelatedLinks games={playNextGames} />
    </article>
  )
}
