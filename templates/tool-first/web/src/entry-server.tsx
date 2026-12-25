import { StrictMode } from 'react'
import { renderToString } from 'react-dom/server'
import { App } from './App'

export const PRERENDER_ROUTES = [
  '/',
  '/pricing',
  '/billing',
  '/account',
  '/login',
  '/about',
  '/privacy',
  '/terms',
  '/refund-policy',
] as const

export function render(pathname: string): string {
  return renderToString(
    <StrictMode>
      <App initialPathname={pathname} />
    </StrictMode>,
  )
}
