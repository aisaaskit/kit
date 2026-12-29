import { Command } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { cn } from '../lib/cn'
import { Link, useRouter } from '../lib/router'
import { Badge } from './ui/badge'
import { buttonClasses } from './ui/button'
import { openCommandPalette } from './ui/command-palette'

export function SiteHeader() {
  const { pathname } = useRouter()
  const { ready, authenticated, pro, displayName } = useAuth()

  const navLinkClass = (href: string) =>
    cn(
      'whitespace-nowrap shrink-0 rounded-md px-2.5 py-1.5 text-sm font-medium no-underline transition-colors',
      pathname === href
        ? 'bg-zinc-100 text-zinc-950 font-semibold'
        : 'text-zinc-600 hover:bg-zinc-100/70 hover:text-zinc-950',
    )

  return (
    <header className="sticky top-0 z-40 h-[52px] border-b border-zinc-200 bg-white/90 backdrop-blur-md">
      <div className="mx-auto flex h-full w-full max-w-[1280px] items-center justify-between gap-2 px-4 sm:gap-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-3 sm:gap-6">
          <Link
            to="/"
            className="inline-flex h-9 min-h-[36px] min-w-[36px] max-w-full items-center gap-2 whitespace-nowrap text-sm font-bold tracking-tight text-zinc-950 no-underline sm:h-8 sm:min-h-0 sm:min-w-0 sm:text-[15px]"
          >
            <img
              src="/favicon.svg"
              alt=""
              width={22}
              height={22}
              className="block shrink-0 rounded-md"
            />
            <span className="truncate">{'{{APP_NAME}}'}</span>
          </Link>

          <nav className="hidden items-center gap-1 sm:inline-flex" aria-label="Primary navigation">
            <Link to="/" className={navLinkClass('/')}>
              Tool
            </Link>
            <Link to="/pricing" className={navLinkClass('/pricing')}>
              Pricing
            </Link>
          </nav>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Link
            to="/pricing"
            className="inline-flex h-9 min-h-[36px] min-w-[36px] items-center justify-center whitespace-nowrap rounded-md px-2.5 text-xs font-medium text-zinc-600 no-underline hover:bg-zinc-100 hover:text-zinc-950 sm:hidden"
          >
            Pricing
          </Link>

          <button
            type="button"
            onClick={() => openCommandPalette()}
            aria-label="Open command palette"
            className="hidden h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 font-mono text-xs text-zinc-500 transition-colors hover:border-zinc-300 hover:text-zinc-900 cursor-pointer md:inline-flex"
          >
            <Command className="h-3 w-3" aria-hidden="true" />
            <span>K</span>
          </button>

          <div
            className="inline-flex shrink-0 items-center gap-1.5 sm:gap-2"
            data-nav-auth
            data-auth-state={ready ? 'ready' : 'pending'}
          >
            {authenticated ? (
              <div id="nav-auth-member" className="inline-flex shrink-0 items-center gap-1.5 sm:gap-2">
                {pro && (
                  <Badge id="nav-pro-badge" variant="solid">
                    PRO
                  </Badge>
                )}
                <Link
                  to="/account"
                  className="inline-flex h-9 min-h-[36px] min-w-[36px] max-w-[110px] shrink-0 items-center justify-center truncate rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 text-xs font-semibold text-zinc-900 no-underline hover:border-zinc-300 sm:h-8 sm:min-h-0 sm:max-w-[170px]"
                >
                  <span id="nav-user-name" className="truncate">
                    {displayName}
                  </span>
                </Link>
                {!pro && (
                  <span className="hidden sm:inline-flex">
                    <Link
                      id="nav-upgrade-link"
                      to="/billing"
                      className={buttonClasses('default', 'sm')}
                    >
                      Upgrade Pro
                    </Link>
                  </span>
                )}
              </div>
            ) : (
              <div id="nav-auth-guest" className="inline-flex shrink-0 items-center gap-1.5 sm:gap-2">
                <Link
                  to="/login"
                  className={buttonClasses('outline', 'sm', 'h-9 min-h-[36px] min-w-[36px] sm:h-8 sm:min-h-0')}
                >
                  Sign In
                </Link>
                <span className="hidden sm:inline-flex">
                  <Link to="/billing" className={buttonClasses('default', 'sm')}>
                    Upgrade Pro
                  </Link>
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
  )
}
