import type { ComparisonRow } from '../data/landing'

export interface ComparisonTableProps {
  id?: string
  heading: string
  caption: string
  columns: readonly [string, string, string]
  rows: readonly ComparisonRow[]
}

export function ComparisonTable({
  id = 'comparison',
  heading,
  caption,
  columns,
  rows,
}: ComparisonTableProps) {
  return (
    <section id={id} aria-labelledby={`${id}-heading`} data-geo-block="comparison-table">
      <div className="mb-4">
        <h2 id={`${id}-heading`} className="m-0 text-xl font-semibold tracking-tight text-zinc-950">
          {heading}
        </h2>
        <p className="mt-1 mb-0 text-sm text-zinc-500">{caption}</p>
      </div>
      <div className="overflow-x-auto rounded-xl border border-zinc-200 bg-white shadow-2xs">
        <table className="w-full border-collapse text-left text-sm">
          <caption className="sr-only">{caption}</caption>
          <thead className="bg-zinc-50 text-zinc-600">
            <tr>
              {columns.map((col) => (
                <th
                  key={col}
                  scope="col"
                  className="border-b border-zinc-200 px-4 py-3 text-xs font-semibold tracking-wider uppercase"
                >
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100">
            {rows.map((row) => (
              <tr key={row.metric} className="transition-colors hover:bg-zinc-50/70">
                <th scope="row" className="px-4 py-3 font-medium text-zinc-950">
                  {row.metric}
                </th>
                <td className="px-4 py-3 text-zinc-600 tabular-nums">{row.freeTier}</td>
                <td className="px-4 py-3 font-semibold text-zinc-950 tabular-nums">{row.proTier}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}
