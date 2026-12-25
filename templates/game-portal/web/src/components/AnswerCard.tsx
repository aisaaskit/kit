export interface AnswerCardProps {
  heading: string
  summary: string
  ctaHref?: string
  ctaLabel?: string
  trackEvent?: string
}

export function AnswerCard({
  heading,
  summary,
  ctaHref,
  ctaLabel,
  trackEvent,
}: AnswerCardProps) {
  return (
    <section
      data-geo-block="answer-card"
      className="mt-8 rounded-xl border border-slate-200 border-l-4 border-l-indigo-600 bg-slate-50 p-5"
    >
      <h2 className="m-0 mb-2 text-xl font-semibold text-slate-900">{heading}</h2>
      <p className="m-0 text-slate-700">{summary}</p>
      {ctaHref && ctaLabel && (
        <p className="mt-4 mb-0">
          <a
            href={ctaHref}
            data-track={trackEvent}
            className="inline-flex items-center rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white no-underline hover:bg-indigo-700"
          >
            {ctaLabel}
          </a>
        </p>
      )}
    </section>
  )
}
