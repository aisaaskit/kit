import { cn } from '../../lib/cn'

export interface SegmentedTabOption<T extends string> {
  value: T
  label: string
  count?: number
}

export interface SegmentedTabsProps<T extends string> {
  options: ReadonlyArray<SegmentedTabOption<T>>
  value: T
  onChange: (value: T) => void
  ariaLabel?: string
  size?: 'sm' | 'md'
  className?: string
}

export function SegmentedTabs<T extends string>({
  options,
  value,
  onChange,
  ariaLabel = 'View options',
  size = 'sm',
  className,
}: SegmentedTabsProps<T>) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        'inline-flex items-center rounded-lg border border-zinc-200 bg-zinc-100 p-0.5',
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              'inline-flex min-h-[36px] min-w-[36px] items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-all cursor-pointer select-none sm:min-h-0 sm:min-w-0',
              size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3 py-1.5 text-sm',
              active
                ? 'bg-white text-zinc-950 shadow-2xs'
                : 'text-zinc-600 hover:text-zinc-950',
            )}
          >
            <span>{opt.label}</span>
            {typeof opt.count === 'number' && (
              <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                {opt.count}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
