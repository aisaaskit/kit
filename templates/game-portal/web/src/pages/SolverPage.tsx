import { useState, type FormEvent } from 'react'
import gamesCatalog from '../../../content/games.json'
import { AnswerCard } from '../components/AnswerCard'
import { FaqAccordion } from '../components/FaqAccordion'
import { PostSolveNudge } from '../components/PostSolveNudge'
import { RelatedLinks } from '../components/RelatedLinks'
import { ResultSpacer } from '../components/ResultSpacer'
import { getPlayNextGames, type PortalCatalog } from '../lib/portal'
import { tracker } from '../lib/tracker'

const catalog = gamesCatalog as PortalCatalog

export function SolverPage({ slug }: { slug: string }) {
  const game = catalog.games.find((g) => g.solverSlug === slug && !g.archived)
  const [board, setBoard] = useState('')
  const [steps, setSteps] = useState<string[] | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)

  if (!game) {
    return (
      <article>
        <h1 className="m-0 mb-2 text-2xl font-bold">Solver not found</h1>
        <a href="/tools/" className="text-indigo-700 hover:underline">
          Browse all solvers
        </a>
      </article>
    )
  }

  const solverTitle = game.solverTitle ?? `${game.title} Solver`
  const playNextGames = getPlayNextGames(catalog, game.slug)

  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    const cleaned = board.trim()
    if (!cleaned) {
      setValidationError('Please enter or paste a puzzle board state before solving.')
      return
    }
    setValidationError(null)
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    tracker.track('solver_attempt', {
      solver_slug: slug,
      game_slug: game.slug,
    })
    setSteps([
      `Parsed ${cleaned.split(/\s+/).length} board token(s) for ${game.title}.`,
      'Preserve at least one open buffer lane or cell before moving high-priority pieces.',
      'Execute matching merges or line clears first to maximize remaining board mobility.',
    ])
    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
    tracker.track('solver_result', {
      solver_slug: slug,
      outcome: 'solved',
      duration_ms: Math.max(0, Math.round(nowMs - startedAt)),
    })
  }

  return (
    <article>
      <h1 className="m-0 mb-2 text-3xl font-bold tracking-tight text-slate-950">
        {solverTitle}
      </h1>
      <p className="m-0 mb-5 text-slate-600">{game.solverSummary ?? game.summary}</p>

      <section aria-label={`${solverTitle} Workspace`}>
        <form
          data-solver-form={slug}
          data-track="solver_attempt"
          onSubmit={onSubmit}
          className="flex flex-col gap-3"
        >
          <label htmlFor="board-input" className="text-sm font-medium text-slate-800">
            Puzzle State
          </label>
          <textarea
            id="board-input"
            name="board"
            rows={4}
            value={board}
            onChange={(e) => {
              setBoard(e.target.value)
              if (validationError) setValidationError(null)
            }}
            aria-invalid={validationError ? 'true' : undefined}
            aria-describedby={validationError ? 'board-input-error' : undefined}
            placeholder="Paste or enter your current board state"
            className="w-full rounded-lg border border-slate-300 bg-white p-3 text-sm"
          />
          {validationError && (
            <p
              id="board-input-error"
              role="alert"
              className="m-0 text-sm font-medium text-rose-700"
            >
              {validationError}
            </p>
          )}
          <div>
            <button
              type="submit"
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white cursor-pointer hover:bg-indigo-700"
            >
              Solve Puzzle
            </button>
          </div>
        </form>

        <ResultSpacer id="solver-output" label="Solver step-by-step output" minHeightPx={220}>
          {steps ? (
            <ol className="m-0 list-decimal space-y-1.5 pl-5 text-sm text-slate-800">
              {steps.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
          ) : (
            <p className="m-0 text-sm text-slate-600">
              Solution steps appear here with zero layout shift (CLS = 0).
            </p>
          )}
        </ResultSpacer>
      </section>

      <PostSolveNudge gameSlug={game.slug} gameTitle={game.title} solverSlug={slug} />

      <AnswerCard
        heading={`How ${solverTitle} Works`}
        summary={game.tldr}
        ctaHref={`/games/${game.slug}/`}
        ctaLabel={`Read full ${game.title} Guide`}
      />

      <FaqAccordion items={game.faqs} emitJsonLd={false} />
      <RelatedLinks heading="More Puzzle Games" games={playNextGames} />
    </article>
  )
}
