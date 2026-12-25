import type { ButtonHTMLAttributes } from 'react'
import { cn } from '../../lib/cn'

export type ButtonVariant = 'default' | 'secondary' | 'outline' | 'ghost' | 'destructive'
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
}

const variantClasses: Record<ButtonVariant, string> = {
  default: 'bg-zinc-950 text-white border-zinc-950 hover:bg-zinc-800 shadow-2xs',
  secondary: 'bg-zinc-100 text-zinc-900 border-zinc-200 hover:bg-zinc-200/80',
  outline: 'bg-white text-zinc-900 border-zinc-200 hover:border-zinc-300 hover:bg-zinc-50 shadow-2xs',
  ghost: 'bg-transparent text-zinc-700 border-transparent hover:bg-zinc-100 hover:text-zinc-950',
  destructive: 'bg-white text-rose-700 border-rose-200 hover:bg-rose-50 hover:border-rose-300',
}

const sizeClasses: Record<ButtonSize, string> = {
  xs: 'h-7 px-2.5 text-xs rounded-md',
  sm: 'h-8 px-3 text-xs rounded-lg',
  md: 'h-9 px-3.5 text-sm rounded-lg',
  lg: 'h-10 px-5 text-sm rounded-lg',
}

export function buttonClasses(
  variant: ButtonVariant = 'default',
  size: ButtonSize = 'md',
  className?: string,
): string {
  return cn(
    'inline-flex items-center justify-center gap-1.5 whitespace-nowrap border font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed no-underline select-none',
    variantClasses[variant],
    sizeClasses[size],
    className,
  )
}

export function Button({
  variant = 'default',
  size = 'md',
  className,
  type = 'button',
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={buttonClasses(variant, size, className)}
      {...props}
    />
  )
}
