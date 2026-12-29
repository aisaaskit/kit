import { useState } from 'react'
import config from '../../../aisaas.config'
import { AnswerCard } from '../components/AnswerCard'
import { ComparisonTable } from '../components/ComparisonTable'
import { FaqAccordion } from '../components/FaqAccordion'
import { RelatedLinks } from '../components/RelatedLinks'
import { ToolWorkbench } from '../components/ToolWorkbench'
import { Workspace } from '../components/Workspace'
import {
  ANSWER_CARD,
  COMPARISON_COLUMNS,
  COMPARISON_ROWS,
  FAQ_ITEMS,
  RELATED_LINKS,
} from '../data/landing'

export function HomePage() {
  const [lastAnalysis, setLastAnalysis] = useState<{
    input: string
    mode: 'quick' | 'detailed'
  } | null>(null)
  const authEnabled = (config.capabilities as readonly string[]).includes('auth')

  return (
    <article>
      <header className="flex flex-wrap items-end justify-between gap-4 pb-3">
        <div className="max-w-3xl">
          <h1 className="m-0 text-3xl font-bold tracking-tight text-zinc-950 sm:text-4xl">
            Check your draft before publishing
          </h1>
          <p className="mt-2.5 mb-0 text-sm text-zinc-600 sm:text-base">
            Check a draft for heading structure, references and length. Get a deterministic score and
            practical edits before you publish.
          </p>
        </div>
        <a
          href="#faq"
          className="inline-flex min-h-[36px] shrink-0 items-center text-xs font-semibold tracking-wide text-zinc-600 uppercase no-underline transition-colors hover:text-zinc-950 sm:min-h-0"
        >
          Scoring guide →
        </a>
      </header>

      <ToolWorkbench onAnalysisReady={setLastAnalysis} />

      <div className="mx-auto mt-16 max-w-5xl space-y-16 sm:mt-20 sm:space-y-20">
        {authEnabled && <Workspace lastAnalysis={lastAnalysis} />}

        <AnswerCard
          heading={ANSWER_CARD.heading}
          summary={ANSWER_CARD.summary}
          highlights={ANSWER_CARD.highlights}
        />

        <ComparisonTable
          heading="Free Public Tool vs Pro Plan"
          caption="Compare free analysis with paid exports."
          columns={COMPARISON_COLUMNS}
          rows={COMPARISON_ROWS}
        />

        <FaqAccordion heading="Frequently Asked Questions" items={FAQ_ITEMS} emitJsonLd={false} />

        <RelatedLinks heading="Explore More" links={RELATED_LINKS} />
      </div>
    </article>
  )
}
