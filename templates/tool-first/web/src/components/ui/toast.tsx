import { useEffect, useState } from 'react'
import { CheckCircle2, AlertTriangle, XCircle, Info, X } from 'lucide-react'
import { cn } from '../../lib/cn'

export type ToastTone = 'default' | 'info' | 'success' | 'warning' | 'error'

export interface ToastInput {
  title: string
  description?: string
  tone?: ToastTone
  durationMs?: number
}

interface ToastItem {
  id: string
  title: string
  description?: string
  tone: ToastTone
  durationMs: number
}

const TOAST_EVENT = 'aisaas:toast'

export function emitToast(input: string | ToastInput): void {
  if (typeof window === 'undefined') return
  const payload: ToastInput = typeof input === 'string' ? { title: input } : input
  window.dispatchEvent(new CustomEvent<ToastInput>(TOAST_EVENT, { detail: payload }))
}

export function ToastHost() {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  useEffect(() => {
    const onToast = (ev: Event) => {
      const detail = (ev as CustomEvent<ToastInput>).detail
      if (!detail?.title) return
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const durationMs = detail.durationMs ?? 3200
      const item: ToastItem = {
        id,
        title: detail.title,
        description: detail.description,
        tone: detail.tone ?? 'default',
        durationMs,
      }
      setToasts((prev) => [...prev.slice(-3), item])
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id))
      }, durationMs)
    }

    window.addEventListener(TOAST_EVENT, onToast)
    return () => window.removeEventListener(TOAST_EVENT, onToast)
  }, [])

  if (toasts.length === 0) return null

  return (
    <div
      aria-live="polite"
      aria-label="Notifications"
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[calc(100vw-2rem)] max-w-sm flex-col gap-2"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role="status"
          className={cn(
            'pointer-events-auto flex items-start gap-2.5 rounded-xl border bg-white px-3.5 py-3 shadow-lg',
            toast.tone === 'success' && 'border-emerald-200',
            toast.tone === 'warning' && 'border-amber-200',
            toast.tone === 'error' && 'border-rose-200',
            toast.tone === 'info' && 'border-sky-200',
            toast.tone === 'default' && 'border-zinc-200',
          )}
        >
          <span className="mt-0.5 shrink-0" aria-hidden="true">
            {toast.tone === 'success' ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
            ) : toast.tone === 'warning' ? (
              <AlertTriangle className="h-4 w-4 text-amber-600" />
            ) : toast.tone === 'error' ? (
              <XCircle className="h-4 w-4 text-rose-600" />
            ) : toast.tone === 'info' ? (
              <Info className="h-4 w-4 text-sky-600" />
            ) : (
              <Info className="h-4 w-4 text-zinc-500" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <p className="m-0 text-xs font-semibold text-zinc-950">{toast.title}</p>
            {toast.description && (
              <p className="mt-0.5 mb-0 text-xs text-zinc-500">{toast.description}</p>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setToasts((prev) => prev.filter((t) => t.id !== toast.id))}
            className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  )
}
