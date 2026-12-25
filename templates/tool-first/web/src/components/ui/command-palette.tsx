import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Command, Search } from 'lucide-react'
import { cn } from '../../lib/cn'
import { useRouter } from '../../lib/router'

export interface CommandPaletteItem {
  id: string
  label: string
  hint?: string
  group: string
  href?: string
  keywords?: string
  onSelect?: () => void
}

const OPEN_EVENT = 'aisaas:open-command-palette'

export function openCommandPalette(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(OPEN_EVENT))
}

const DEFAULT_ITEMS: readonly CommandPaletteItem[] = [
  {
    id: 'go-workbench',
    label: 'Open Readiness Workbench',
    hint: '/',
    group: 'Navigation',
    href: '/#workbench',
    keywords: 'tool analyzer draft studio home',
  },
  {
    id: 'go-pricing',
    label: 'Pricing & Plans',
    hint: '/pricing',
    group: 'Navigation',
    href: '/pricing',
    keywords: 'pro monthly lifetime compare',
  },
  {
    id: 'go-billing',
    label: 'Billing & Checkout',
    hint: '/billing',
    group: 'Navigation',
    href: '/billing',
    keywords: 'upgrade paddle subscription',
  },
  {
    id: 'go-account',
    label: 'Account Center',
    hint: '/account',
    group: 'Navigation',
    href: '/account',
    keywords: 'profile orders receipts settings',
  },
  {
    id: 'go-comparison',
    label: 'Free vs Pro Comparison',
    hint: '#comparison',
    group: 'Sections',
    href: '/#comparison',
    keywords: 'table limits exports',
  },
  {
    id: 'go-faq',
    label: 'Scoring Guide & FAQ',
    hint: '#faq',
    group: 'Sections',
    href: '/#faq',
    keywords: 'help questions privacy score',
  },
]

export interface CommandPaletteProps {
  items?: ReadonlyArray<CommandPaletteItem>
}

export function CommandPalette({ items }: CommandPaletteProps) {
  const { navigate } = useRouter()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const allItems = useMemo(
    () => (items && items.length > 0 ? items : DEFAULT_ITEMS),
    [items],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return allItems
    return allItems.filter((item) => {
      const hay = `${item.label} ${item.group} ${item.hint ?? ''} ${item.keywords ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [allItems, query])

  useEffect(() => {
    setActiveIndex(0)
  }, [query, open])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((prev) => !prev)
        return
      }
      if (e.key === 'Escape' && open) {
        e.preventDefault()
        setOpen(false)
      }
    }
    const onCustomOpen = () => setOpen(true)

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener(OPEN_EVENT, onCustomOpen)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener(OPEN_EVENT, onCustomOpen)
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      setQuery('')
      return
    }
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }, [open])

  const execute = (item: CommandPaletteItem) => {
    setOpen(false)
    if (item.onSelect) {
      item.onSelect()
      return
    }
    if (item.href) {
      navigate(item.href)
    }
  }

  if (!open) return null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      className="fixed inset-0 z-50 flex items-start justify-center bg-zinc-950/35 px-4 pt-[14vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false)
      }}
    >
      <div className="w-full max-w-lg overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl">
        <div className="flex items-center gap-2.5 border-b border-zinc-200 px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-zinc-400" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActiveIndex((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActiveIndex((i) =>
                  filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0,
                )
              } else if (e.key === 'Enter' && filtered[activeIndex]) {
                e.preventDefault()
                execute(filtered[activeIndex])
              }
            }}
            placeholder="Jump to a tool, page, or section…"
            aria-label="Search commands"
            className="w-full bg-transparent text-sm text-zinc-950 placeholder:text-zinc-400 focus:outline-none"
          />
          <kbd className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
            ESC
          </kbd>
        </div>

        <div className="max-h-72 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <p className="m-0 px-3 py-6 text-center text-xs text-zinc-500">
              No matching commands.
            </p>
          ) : (
            <ul className="m-0 list-none space-y-0.5 p-0" role="listbox">
              {filtered.map((item, idx) => {
                const selected = idx === activeIndex
                return (
                  <li key={item.id} role="option" aria-selected={selected}>
                    <button
                      type="button"
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => execute(item)}
                      className={cn(
                        'flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors cursor-pointer',
                        selected ? 'bg-zinc-100 text-zinc-950' : 'text-zinc-700 hover:bg-zinc-50',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Command className="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
                        <span className="truncate font-medium">{item.label}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-zinc-400">
                        {item.hint && <span>{item.hint}</span>}
                        <ArrowRight className="h-3 w-3" aria-hidden="true" />
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}
