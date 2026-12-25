import { useId } from 'react'
import type { RelatedLinkItem } from '../data/landing'

export interface RelatedLinksProps {
  heading?: string
  links: readonly RelatedLinkItem[]
}

export function RelatedLinks({ heading = 'Related Resources', links }: RelatedLinksProps) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} data-geo-block="related-links">
      <h2 id={headingId} className="m-0 mb-4 text-xl font-semibold tracking-tight text-zinc-950">
        {heading}
      </h2>
      <nav aria-label="Related resources">
        <ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2">
          {links.map((link) => (
            <li key={link.href}>
              <a
                href={link.href}
                className="flex h-full flex-col gap-1 rounded-xl border border-zinc-200 bg-white px-5 py-4 text-zinc-950 no-underline shadow-2xs transition-colors hover:border-zinc-900"
              >
                <strong className="text-sm font-semibold">{link.title}</strong>
                <span className="text-sm text-zinc-500">{link.description}</span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </section>
  )
}
