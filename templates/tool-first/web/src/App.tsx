import { useEffect } from 'react'
import { SiteFooter } from './components/SiteFooter'
import { SiteHeader } from './components/SiteHeader'
import { CommandPalette } from './components/ui/command-palette'
import { ToastHost } from './components/ui/toast'
import { LANDING_META } from './data/landing'
import { AuthProvider } from './lib/auth'
import { cn } from './lib/cn'
import { Link, RouterProvider, useRouter } from './lib/router'
import { AccountPage } from './pages/AccountPage'
import { BillingPage } from './pages/BillingPage'
import { HomePage } from './pages/HomePage'
import { LegalPage } from './pages/LegalPage'
import { LoginPage } from './pages/LoginPage'
import { PricingPage } from './pages/PricingPage'

function NotFoundPage() {
  return (
    <article className="max-w-2xl space-y-4">
      <h1 className="m-0 text-3xl font-bold tracking-tight text-slate-950">Page Not Found</h1>
      <p className="text-slate-700">
        The requested page does not exist on {'{{APP_NAME}}'}. Use the navigation links or return to
        the free readiness analyzer workbench.
      </p>
      <p className="pt-2">
        <Link to="/" className="font-semibold text-zinc-950 underline underline-offset-4">
          ← Back to {'{{APP_NAME}}'}
        </Link>
      </p>
    </article>
  )
}

function PageSwitch() {
  const { pathname } = useRouter()

  switch (pathname) {
    case '/':
      return <HomePage />
    case '/pricing':
      return <PricingPage />
    case '/billing':
      return <BillingPage />
    case '/account':
      return <AccountPage />
    case '/login':
      return <LoginPage />
    case '/about':
      return <LegalPage kind="about" />
    case '/privacy':
      return <LegalPage kind="privacy" />
    case '/terms':
      return <LegalPage kind="terms" />
    case '/refund-policy':
      return <LegalPage kind="refund-policy" />
    default:
      return <NotFoundPage />
  }
}

const APP_NAME = '{{APP_NAME}}'

function clampTitle(rawTitle: string): string {
  if (rawTitle.length <= 60) return rawTitle
  return `${rawTitle.slice(0, 57).trimEnd()}...`
}

export function resolveDocumentTitle(pathname: string): string {
  const cleanPath = pathname.replace(/\/+$/, '') || '/'
  switch (cleanPath) {
    case '/':
      return clampTitle(LANDING_META.title)
    case '/pricing':
      return clampTitle(`Pricing — ${APP_NAME}`)
    case '/billing':
      return clampTitle(`Billing & Plans — ${APP_NAME}`)
    case '/account':
      return clampTitle(`Account Center — ${APP_NAME}`)
    case '/login':
      return clampTitle(`Sign In — ${APP_NAME}`)
    case '/about':
      return clampTitle(`About — ${APP_NAME}`)
    case '/privacy':
      return clampTitle(`Privacy Policy — ${APP_NAME}`)
    case '/terms':
      return clampTitle(`Terms of Service — ${APP_NAME}`)
    case '/refund-policy':
      return clampTitle(`Refund Policy — ${APP_NAME}`)
    default:
      return clampTitle(`Page Not Found — ${APP_NAME}`)
  }
}

function AppShell() {
  const { pathname } = useRouter()
  const isStudioRoute = pathname === '/'

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.title = resolveDocumentTitle(pathname)
  }, [pathname])

  return (
    <div className="flex min-h-screen flex-col bg-[#FAFAFA] text-zinc-950">
      <SiteHeader />
      <main
        className={cn(
          'mx-auto w-full max-w-[1280px] flex-1 px-4 sm:px-6',
          isStudioRoute ? 'py-6 sm:py-8' : 'py-10 sm:py-12',
        )}
      >
        <PageSwitch />
      </main>
      <SiteFooter />
      <CommandPalette />
      <ToastHost />
    </div>
  )
}

export function App({ initialPathname }: { initialPathname?: string } = {}) {
  return (
    <RouterProvider initialPathname={initialPathname}>
      <AuthProvider>
        <AppShell />
      </AuthProvider>
    </RouterProvider>
  )
}
