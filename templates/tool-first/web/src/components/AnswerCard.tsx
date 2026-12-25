import { useId } from 'react'

export interface AnswerCardProps {
  heading: string
  summary: string
  highlights?: readonly string[]
}

export function AnswerCard({ heading, summary, highlights = [] }: AnswerCardProps) {
  const headingId = useId()
  return (
    <section
      aria-labelledby={headingId}
      data-geo-block="answer-card"
      className="rounded-xl border border-zinc-200 border-l-4 border-l-zinc-950 bg-white px-6 py-6 shadow-2xs"
    >
      <h2 id={headingId} className="m-0 mb-2 text-xl font-semibold tracking-tight text-zinc-950">
        {heading}
      </h2>
      <p className="m-0 text-sm leading-relaxed text-zinc-700 sm:text-[15px]">{summary}</p>
      {highlights.length > 0 && (
        <ul className="mt-4 mb-0 list-disc space-y-1.5 pl-5 text-sm text-zinc-700">
          {highlights.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ul>
      )}
    </section>
  )
}
