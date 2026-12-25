import type { ReactNode } from 'react'
import { Search } from 'lucide-react'
import { cn } from '../../lib/cn'

export interface DataGridColumn<T> {
  key: string
  header: string
  align?: 'left' | 'right' | 'center'
  widthClass?: string
  cell: (row: T) => ReactNode
}

export interface DataGridFilterOption {
  value: string
  label: string
  count?: number
}

export interface DataGridProps<T> {
  columns: ReadonlyArray<DataGridColumn<T>>
  rows: ReadonlyArray<T>
  rowKey: (row: T, index: number) => string
  filters?: ReadonlyArray<DataGridFilterOption>
  activeFilter?: string
  onFilterChange?: (value: string) => void
  searchQuery?: string
  onSearchChange?: (query: string) => void
  searchPlaceholder?: string
  toolbarRight?: ReactNode
  emptyTitle?: string
  emptyDescription?: string
  maxHeightClass?: string
  caption?: string
  className?: string
}

export function DataGridEmpty({
  title = 'No matching rows',
  description = 'Adjust your filters or run an analysis to populate this table.',
}: {
  title?: string
  description?: string
}) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-10 text-center">
      <p className="m-0 text-sm font-medium text-zinc-900">{title}</p>
      <p className="mt-1 mb-0 max-w-sm text-xs text-zinc-500">{description}</p>
    </div>
  )
}

export function DataGrid<T>({
  columns,
  rows,
  rowKey,
  filters,
  activeFilter,
  onFilterChange,
  searchQuery,
  onSearchChange,
  searchPlaceholder = 'Filter rows…',
  toolbarRight,
  emptyTitle,
  emptyDescription,
  maxHeightClass = 'max-h-[420px]',
  caption,
  className,
}: DataGridProps<T>) {
  const showToolbar = Boolean((filters && filters.length > 0) || onSearchChange || toolbarRight)

  return (
    <div
      className={cn(
        'overflow-hidden rounded-lg border border-zinc-200 bg-white',
        className,
      )}
    >
      {showToolbar && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-zinc-200 bg-zinc-50/80 px-3 py-2">
          <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Grid filters">
            {filters?.map((opt) => {
              const selected = activeFilter === opt.value
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => onFilterChange?.(opt.value)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                    selected
                      ? 'bg-zinc-950 text-white'
                      : 'text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-950',
                  )}
                >
                  <span>{opt.label}</span>
                  {typeof opt.count === 'number' && (
                    <span
                      className={cn(
                        'font-mono text-[11px] tabular-nums',
                        selected ? 'text-zinc-300' : 'text-zinc-400',
                      )}
                    >
                      {opt.count}
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          <div className="flex items-center gap-2">
            {onSearchChange && (
              <label className="relative flex items-center">
                <Search
                  className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-zinc-400"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={searchQuery ?? ''}
                  onChange={(e) => onSearchChange(e.target.value)}
                  placeholder={searchPlaceholder}
                  aria-label={searchPlaceholder}
                  className="h-7 w-44 rounded-md border border-zinc-200 bg-white pl-8 pr-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-zinc-900 focus:outline-none sm:w-52"
                />
              </label>
            )}
            {toolbarRight}
          </div>
        </div>
      )}

      {rows.length === 0 ? (
        <DataGridEmpty title={emptyTitle} description={emptyDescription} />
      ) : (
        <div className={cn('overflow-auto', maxHeightClass)}>
          <table className="w-full border-collapse text-left text-xs">
            {caption && <caption className="sr-only">{caption}</caption>}
            <thead className="sticky top-0 z-10 bg-zinc-50/95 text-zinc-500 backdrop-blur-xs">
              <tr>
                {columns.map((col) => (
                  <th
                    key={col.key}
                    scope="col"
                    className={cn(
                      'border-b border-zinc-200 px-3 py-2 font-semibold tracking-wider uppercase text-[11px] whitespace-nowrap',
                      col.align === 'right' && 'text-right',
                      col.align === 'center' && 'text-center',
                      col.widthClass,
                    )}
                  >
                    {col.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 text-zinc-800">
              {rows.map((row, idx) => (
                <tr key={rowKey(row, idx)} className="transition-colors hover:bg-zinc-50/90">
                  {columns.map((col) => (
                    <td
                      key={col.key}
                      className={cn(
                        'px-3 py-2.5 align-top',
                        col.align === 'right' && 'text-right tabular-nums',
                        col.align === 'center' && 'text-center',
                      )}
                    >
                      {col.cell(row)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
