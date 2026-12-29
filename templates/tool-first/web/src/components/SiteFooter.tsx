import { cn } from '../lib/cn'
import { Link } from '../lib/router'

export function SiteFooter() {
  const footerLinkClass =
    'inline-flex min-h-[36px] min-w-[36px] items-center justify-center text-zinc-500 no-underline transition-colors hover:text-zinc-950 sm:min-h-0 sm:min-w-0'

  return (
    <footer className="mt-20 border-t border-zinc-200 bg-white">
      <div className="mx-auto flex w-full max-w-[1280px] flex-wrap items-center justify-between gap-4 px-4 py-8 text-xs text-zinc-500 sm:px-6">
        <span className="font-medium text-zinc-700">
          © {new Date().getUTCFullYear()} {'{{APP_NAME}}'}
        </span>
        <nav aria-label="Footer navigation" className="flex flex-wrap items-center gap-x-5 gap-y-1 sm:gap-5">
          <Link to="/pricing" className={footerLinkClass}>
            Pricing
          </Link>
          <Link to="/billing" className={footerLinkClass}>
            Billing
          </Link>
          <Link to="/about" className={footerLinkClass}>
            About
          </Link>
          <Link to="/privacy" className={footerLinkClass}>
            Privacy
          </Link>
          <Link to="/terms" className={footerLinkClass}>
            Terms
          </Link>
          <Link to="/refund-policy" className={footerLinkClass}>
            Refund Policy
          </Link>
          <a href="/llms.txt" className={cn(footerLinkClass, 'font-mono')}>
            llms.txt
          </a>
        </nav>
      </div>
    </footer>
  )
}
