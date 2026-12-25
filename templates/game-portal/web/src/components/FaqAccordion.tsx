import { buildFaqPageJsonLd } from '@aisaaskit/kit/seo'
import type { FaqItem } from '../lib/portal'

export interface FaqAccordionProps {
  id?: string
  heading?: string
  items: readonly FaqItem[]
  emitJsonLd?: boolean
}

export function FaqAccordion({
  id = 'faq',
  heading = 'Frequently Asked Questions',
  items,
  emitJsonLd = true,
}: FaqAccordionProps) {
  const faqJsonLd = buildFaqPageJsonLd(items)

  return (
    <section id={id} data-geo-block="faq-accordion" className="mt-8">
      <h2 className="m-0 mb-3 text-xl font-semibold text-slate-900">{heading}</h2>
      <div className="space-y-2.5">
        {items.map((item) => (
          <details
            key={item.question}
            className="rounded-lg border border-slate-200 bg-white px-4 py-3"
          >
            <summary className="cursor-pointer font-semibold text-slate-900">
              {item.question}
            </summary>
            <p className="mt-2 mb-0 text-sm text-slate-600">{item.answer}</p>
          </details>
        ))}
      </div>
      {emitJsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd).replace(/</g, '\\u003c') }}
        />
      )}
    </section>
  )
}
