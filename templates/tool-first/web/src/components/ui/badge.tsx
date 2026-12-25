import type { HTMLAttributes } from 'react'
import { cn } from '../../lib/cn'

export type BadgeVariant =
  | 'default'
  | 'solid'
  | 'secondary'
  | 'outline'
  | 'success'
  | 'warning'
  | 'destructive'

const badgeVariants: Record<BadgeVariant, string> = {
  default: 'bg-zinc-950 text-white border-zinc-950',
  solid: 'bg-zinc-950 text-white border-zinc-950',
  secondary: 'bg-zinc-100 text-zinc-700 border-zinc-200',
  outline: 'bg-white text-zinc-700 border-zinc-200',
  success: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  warning: 'bg-amber-50 text-amber-800 border-amber-200',
  destructive: 'bg-rose-50 text-rose-700 border-rose-200',
}

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant
}

export function Badge({ variant = 'default', className, ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-semibold tracking-wide',
        badgeVariants[variant],
        className,
      )}
      {...props}
    />
  )
}
