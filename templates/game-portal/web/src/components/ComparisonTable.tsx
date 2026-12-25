export interface ComparisonRow {
  label: string
  value: string
}

export interface ComparisonTableProps {
  caption: string
  rows: readonly ComparisonRow[]
}

export function ComparisonTable({ caption, rows }: ComparisonTableProps) {
  return (
    <section data-geo-block="comparison-table" className="mt-8">
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full border-collapse text-left text-sm">
          <caption className="px-4 py-2 text-left text-xs text-slate-500">{caption}</caption>
          <thead className="bg-slate-50 text-slate-700">
            <tr>
              <th scope="col" className="border-b border-slate-200 px-4 py-2.5 font-semibold">
                Item
              </th>
              <th scope="col" className="border-b border-slate-200 px-4 py-2.5 font-semibold">
                Details
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label} className="border-b border-slate-100 last:border-b-0">
                <th scope="row" className="px-4 py-2.5 font-medium text-slate-900">
                  {row.label}
                </th>
                <td className="px-4 py-2.5 text-slate-600">{row.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}
