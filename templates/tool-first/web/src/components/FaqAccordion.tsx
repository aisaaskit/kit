import { buildFaqPageJsonLd } from '@aisaaskit/kit/seo'
import type { FaqItem } from '../data/landing'

export interface FaqAccordionProps {
  id?: string
  heading?: string
  items: readonly FaqItem[]
  /** Pass `false` when the Worker SSR shell already emitted `FAQPage` JSON-LD in `<head>`. */
  emitJsonLd?: boolean
}

export function FaqAccordion({
  id = 'faq',
  heading = 'Frequently Asked Questions',
  items,
  emitJsonLd = true,
}: FaqAccordionProps) {
  // Single source of truth: FAQPage JSON-LD is generated from the EXACT SAME `items` array.
  const faqJsonLd = buildFaqPageJsonLd(items)

  return (
    <section id={id} aria-labelledby={`${id}-heading`} data-geo-block="faq-accordion">
      <h2 id={`${id}-heading`} className="m-0 mb-4 text-xl font-semibold tracking-tight text-zinc-950">
        {heading}
      </h2>
      <div className="divide-y divide-zinc-200 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xs">
        {items.map((item) => (
          <details key={item.question} className="group">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between px-5 py-4 font-semibold text-zinc-950 transition-colors group-open:text-zinc-950">
              {item.question}
            </summary>
            <p className="m-0 px-5 pb-4 text-sm leading-relaxed text-zinc-600">{item.answer}</p>
          </details>
        ))}
      </div>
      {emitJsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(faqJsonLd).replace(/</g, '\\u003c'),
          }}
        />
      )}
    </section>
  )
}
