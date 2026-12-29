import { twMerge } from 'tailwind-merge'

export function cn(...classes: Array<string | false | null | undefined>): string {
  const joined = classes.filter(Boolean).join(' ')
  return typeof twMerge === 'function' ? twMerge(joined) : joined
}
