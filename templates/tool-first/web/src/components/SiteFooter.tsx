import { cn } from '../lib/cn'
import { Link, useRouter } from '../lib/router'

export function SiteFooter() {
  const { pathname } = useRouter()
  const containerClass = pathname === '/' ? 'max-w-[1400px]' : 'max-w-6xl'

  return (
    <footer className="mt-20 border-t border-zinc-200 bg-white">
      <div
        className={cn(
          'mx-auto flex w-full flex-wrap items-center justify-between gap-4 px-4 py-8 text-xs text-zinc-500 sm:px-6',
          containerClass,
        )}
      >
        <span className="font-medium text-zinc-700">
          © {new Date().getUTCFullYear()} {'{{APP_NAME}}'}
        </span>
        <nav aria-label="Footer navigation" className="flex flex-wrap items-center gap-5">
          <Link to="/pricing" className="text-zinc-500 no-underline transition-colors hover:text-zinc-950">
            Pricing
          </Link>
          <Link to="/billing" className="text-zinc-500 no-underline transition-colors hover:text-zinc-950">
            Billing
          </Link>
          <Link to="/about" className="text-zinc-500 no-underline transition-colors hover:text-zinc-950">
            About
          </Link>
          <Link to="/privacy" className="text-zinc-500 no-underline transition-colors hover:text-zinc-950">
            Privacy
          </Link>
          <Link to="/terms" className="text-zinc-500 no-underline transition-colors hover:text-zinc-950">
            Terms
          </Link>
          <Link to="/refund-policy" className="text-zinc-500 no-underline transition-colors hover:text-zinc-950">
            Refund Policy
          </Link>
          <a href="/llms.txt" className="font-mono text-zinc-500 no-underline transition-colors hover:text-zinc-950">
            llms.txt
          </a>
        </nav>
      </div>
    </footer>
  )
}
