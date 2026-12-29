import type { HTMLAttributes, ReactNode } from 'react'
import { cn } from '../../lib/cn'

export interface StudioFrameProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode
}

/**
 * Industrial Studio / Workbench outer frame with 1px hairline border and structured chrome zones.
 */
export function StudioFrame({ className, children, ...props }: StudioFrameProps) {
  return (
    <div
      className={cn(
        'overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xs',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  )
}

export interface StudioTopBarProps extends HTMLAttributes<HTMLDivElement> {
  left?: ReactNode
  right?: ReactNode
  children?: ReactNode
}

/**
 * Compact 44px chrome strip atop a StudioFrame for panel titles, mode switches, and quick actions.
 */
export function StudioTopBar({ left, right, children, className, ...props }: StudioTopBarProps) {
  return (
    <div
      className={cn(
        'flex min-h-[44px] flex-wrap items-center justify-between gap-3 border-b border-zinc-200 bg-zinc-50/90 px-4 py-2',
        className,
      )}
      {...props}
    >
      {children ? (
        children
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-2.5">{left}</div>
          {right && <div className="flex min-w-0 flex-wrap items-center gap-2">{right}</div>}
        </>
      )}
    </div>
  )
}

export interface StudioSplitBodyProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode
}

/**
 * Desktop 12-column Split-Pane body (`lg:grid-cols-12`) with crisp 1px hairline divider.
 */
export function StudioSplitBody({ className, children, ...props }: StudioSplitBodyProps) {
  return (
    <div
      className={cn(
        'grid grid-cols-1 divide-y divide-zinc-200 lg:grid-cols-12 lg:divide-x lg:divide-y-0',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  )
}

export interface SplitPaneProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode
  spanClassName?: string
}

export function SplitPaneLeft({
  spanClassName = 'lg:col-span-5',
  className,
  children,
  ...props
}: SplitPaneProps) {
  return (
    <div
      className={cn('flex min-w-0 flex-col bg-white p-4 sm:p-5', spanClassName, className)}
      {...props}
    >
      {children}
    </div>
  )
}

export function SplitPaneRight({
  spanClassName = 'lg:col-span-7',
  className,
  children,
  ...props
}: SplitPaneProps) {
  return (
    <div
      className={cn('flex min-w-0 flex-col bg-zinc-50/40 p-4 sm:p-5', spanClassName, className)}
      {...props}
    >
      {children}
    </div>
  )
}

export interface StudioStatusBarProps extends HTMLAttributes<HTMLDivElement> {
  left?: ReactNode
  right?: ReactNode
  children?: ReactNode
}

/**
 * Monospace tabular-nums bottom status strip for live counts, latency, and keyboard hints.
 */
export function StudioStatusBar({ left, right, children, className, ...props }: StudioStatusBarProps) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200 bg-zinc-50 px-4 py-2 font-mono text-[11px] text-zinc-500 tabular-nums',
        className,
      )}
      {...props}
    >
      {children ? (
        children
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">{left}</div>
          {right && <div className="flex flex-wrap items-center gap-3">{right}</div>}
        </>
      )}
    </div>
  )
}
