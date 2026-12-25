import type { ReactNode } from 'react'

export interface ResultSpacerProps {
  id: string
  label: string
  minHeightPx?: number
  children?: ReactNode
}

export function ResultSpacer({
  id,
  label,
  minHeightPx = 180,
  children,
}: ResultSpacerProps) {
  return (
    <div
      id={id}
      role="region"
      data-result-spacer="true"
      aria-label={label}
      aria-live="polite"
      className="mt-5 rounded-xl border border-dashed border-slate-300 bg-slate-50 p-4 [contain:layout]"
      style={{ minHeight: `${minHeightPx}px` }}
    >
      {children}
    </div>
  )
}
