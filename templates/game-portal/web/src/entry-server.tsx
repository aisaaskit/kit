import { StrictMode } from 'react'
import { renderToString } from 'react-dom/server'
import gamesCatalog from '../../content/games.json'
import { App } from './App'
import type { PortalCatalog } from './lib/portal'

const catalog = gamesCatalog as PortalCatalog

export function getPrerenderRoutes(): string[] {
  const activeGames = catalog.games.filter((g) => !g.archived)
  const routes = [
    '/',
    '/games/',
    '/tools/',
    '/about/',
    '/privacy/',
    '/terms/',
    '/contact/',
  ]
  for (const game of activeGames) {
    routes.push(`/games/${game.slug}/`)
    routes.push(`/games/${game.slug}/play/`)
    if (game.solverSlug) {
      routes.push(`/tools/${game.solverSlug}/`)
    }
  }
  return routes
}

export function render(pathname: string): string {
  return renderToString(
    <StrictMode>
      <App initialPathname={pathname} />
    </StrictMode>,
  )
}
