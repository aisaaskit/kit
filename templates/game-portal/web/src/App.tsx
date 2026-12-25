import { useEffect, useState } from 'react'
import gamesCatalog from '../../content/games.json'
import type { PortalCatalog } from './lib/portal'
import { tracker } from './lib/tracker'
import { GameGuidePage } from './pages/GameGuidePage'
import { GamePlayPage } from './pages/GamePlayPage'
import { GamesIndexPage } from './pages/GamesIndexPage'
import { HomePage } from './pages/HomePage'
import { InfoPage } from './pages/InfoPage'
import { SolverPage } from './pages/SolverPage'
import { ToolsIndexPage } from './pages/ToolsIndexPage'

const catalog = gamesCatalog as PortalCatalog

function normalizePath(raw: string): string {
  if (!raw || raw === '/') return '/'
  return raw.replace(/\/+$/, '') || '/'
}

export function App({ initialPathname }: { initialPathname?: string } = {}) {
  const [pathname, setPathname] = useState(() =>
    normalizePath(
      initialPathname ?? (typeof window !== 'undefined' ? window.location.pathname : '/'),
    ),
  )

  useEffect(() => {
    const onPop = () => setPathname(normalizePath(window.location.pathname))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    tracker.pageView(pathname)
  }, [pathname])

  const playMatch = /^\/games\/([^/]+)\/play$/.exec(pathname)
  const guideMatch = /^\/games\/([^/]+)$/.exec(pathname)
  const solverMatch = /^\/tools\/([^/]+)$/.exec(pathname)

  let page = (
    <article>
      <h1 className="m-0 mb-2 text-2xl font-bold text-slate-950">Page Not Found</h1>
      <p className="m-0 mb-4 text-slate-600">
        The requested puzzle page does not exist.
      </p>
      <a href="/" className="font-semibold text-indigo-700 hover:underline">
        ← Back to {catalog.site_name}
      </a>
    </article>
  )
  if (pathname === '/') page = <HomePage />
  else if (playMatch) page = <GamePlayPage slug={playMatch[1]} />
  else if (guideMatch) page = <GameGuidePage slug={guideMatch[1]} />
  else if (solverMatch) page = <SolverPage slug={solverMatch[1]} />
  else if (pathname === '/games') page = <GamesIndexPage />
  else if (pathname === '/tools') page = <ToolsIndexPage />
  else if (pathname === '/about') page = <InfoPage section="about" />
  else if (pathname === '/privacy') page = <InfoPage section="privacy" />
  else if (pathname === '/terms') page = <InfoPage section="terms" />
  else if (pathname === '/contact') page = <InfoPage section="contact" />

  return (
    <div className="flex min-h-screen flex-col">
      <header data-site-shell="header" className="border-b border-slate-200 bg-white">
        <nav
          data-site-nav="primary"
          aria-label="Main navigation"
          className="mx-auto flex max-w-4xl items-center gap-6 px-4 py-3.5 text-sm font-medium"
        >
          <a href="/" className="font-bold text-slate-950 no-underline">
            {catalog.site_name}
          </a>
          <a href="/games/" className="text-slate-600 no-underline hover:text-slate-950">
            Games
          </a>
          <a href="/tools/" className="text-slate-600 no-underline hover:text-slate-950">
            Solvers
          </a>
          <a href="/about/" className="text-slate-600 no-underline hover:text-slate-950">
            About
          </a>
        </nav>
      </header>

      <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8">{page}</main>

      <footer data-site-shell="footer" className="mt-12 border-t border-slate-200 bg-slate-50">
        <div className="mx-auto flex max-w-4xl flex-wrap gap-3 px-4 py-5 text-sm text-slate-600">
          <a href="/about/" className="text-slate-600 no-underline hover:text-slate-950">
            About
          </a>
          <span>·</span>
          <a href="/privacy/" className="text-slate-600 no-underline hover:text-slate-950">
            Privacy
          </a>
          <span>·</span>
          <a href="/terms/" className="text-slate-600 no-underline hover:text-slate-950">
            Terms
          </a>
          <span>·</span>
          <a href="/contact/" className="text-slate-600 no-underline hover:text-slate-950">
            Contact
          </a>
        </div>
      </footer>
    </div>
  )
}
