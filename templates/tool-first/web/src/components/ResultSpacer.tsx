import type { ReactNode } from 'react'
import { cn } from '../lib/cn'

export interface ResultSpacerProps {
  id?: string
  minHeight?: string
  label?: string
  className?: string
  children?: ReactNode
}

export function ResultSpacer({
  id = 'result-region',
  minHeight = '240px',
  label = 'Analysis result',
  className,
  children,
}: ResultSpacerProps) {
  return (
    <div
      id={id}
      role="region"
      data-result-spacer="true"
      aria-label={label}
      aria-live="polite"
      className={cn(
        'block rounded-lg border border-zinc-200 bg-white px-5 py-4 [contain:layout]',
        className,
      )}
      style={{ minHeight }}
    >
      {children}
    </div>
  )
}
