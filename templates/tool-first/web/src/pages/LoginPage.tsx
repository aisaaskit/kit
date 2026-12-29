import { useEffect, useState } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card'
import { useAuth } from '../lib/auth'
import { cn } from '../lib/cn'
import { Link, useRouter } from '../lib/router'
import { tracker } from '../lib/tracker'

export function sanitizeNext(raw: string | null): string {
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return '/account'
  const trimmed = raw.trim()
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\')
  ) {
    return '/account'
  }
  const lower = trimmed.toLowerCase()
  if (
    lower === '/login' ||
    lower.startsWith('/login?') ||
    lower.startsWith('/login/') ||
    lower.startsWith('/login#')
  ) {
    return '/account'
  }
  try {
    const parsed = new URL(trimmed, 'https://a.invalid')
    if (parsed.origin !== 'https://a.invalid') return '/account'
    const parsedPath = parsed.pathname.toLowerCase()
    if (parsedPath === '/login' || parsedPath.startsWith('/login/')) return '/account'
  } catch {
    return '/account'
  }
  return trimmed
}

export function LoginPage() {
  const { search } = useRouter()
  const { authenticated, googleConfigured, loading } = useAuth()
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => {
    setHydrated(true)
  }, [])
  const params = new URLSearchParams(search)
  const nextPath = sanitizeNext(params.get('next'))
  const googleHref = `/api/auth/google?next=${encodeURIComponent(nextPath)}&visitor=${encodeURIComponent(tracker.visitorId)}`
  const showPreparing = hydrated && loading

  return (
    <section className="mt-4 grid grid-cols-1 gap-8 md:grid-cols-12 items-start">
      <div className="md:col-span-6">
        <p className="m-0 mb-2 font-mono text-xs font-semibold tracking-wider text-zinc-500 uppercase">
          Account Access
        </p>
        <h1 className="m-0 mb-3 text-3xl font-bold tracking-tight text-zinc-950">
          Sign in to {'{{APP_NAME}}'}
        </h1>
        <p className="m-0 mb-5 text-zinc-600">
          Authenticate securely with your Google account (OAuth 2.0 + PKCE). No passwords to remember or reset.
        </p>
        <ul className="m-0 mb-6 list-disc space-y-2 pl-5 text-sm text-zinc-700">
          <li>Sync your display name and company details in Account Center</li>
          <li>Access Pro CSV exports and order receipts across devices</li>
          <li>Manage upgrades and plan status in one place</li>
        </ul>
        <p className="m-0 text-sm text-zinc-600">
          Just running a quick check?{' '}
          <Link to="/" className="font-semibold text-zinc-950 underline underline-offset-4">
            Use the free public tool
          </Link>{' '}
          with zero login required.
        </p>
      </div>

      <Card className="md:col-span-6">
        <CardHeader>
          <CardTitle>Continue with Google</CardTitle>
          <p className="mt-1 mb-0 text-sm text-slate-600">
            Use your Google or Gmail account to sign in or create your workspace automatically.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          {authenticated && (
            <div
              id="already-signed-in"
              className="rounded-lg border border-emerald-200 bg-emerald-50 p-3.5 text-sm text-emerald-900"
            >
              <p className="m-0 font-semibold">You are already signed in.</p>
              <Link
                id="continue-account-link"
                to={nextPath}
                className="mt-1 inline-block font-semibold text-emerald-800 hover:underline"
              >
                Go to Account Center →
              </Link>
            </div>
          )}

          {!loading && !googleConfigured && (
            <div
              id="oauth-setup-banner"
              className="rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm text-amber-900"
            >
              <strong>Google OAuth not configured yet</strong>
              <p className="mt-1 mb-0">
                Configure <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> in Worker secrets to enable Google sign-in on this environment.
              </p>
            </div>
          )}

          <a
            id="google-signin-btn"
            href={!loading && googleConfigured ? googleHref : undefined}
            aria-disabled={loading || !googleConfigured ? 'true' : undefined}
            aria-busy={showPreparing ? 'true' : undefined}
            tabIndex={loading || !googleConfigured ? -1 : undefined}
            className={cn(
              'inline-flex min-h-[42px] w-full items-center justify-center gap-2.5 rounded-lg border border-zinc-200 bg-white px-4 py-2.5 text-sm font-semibold text-zinc-950 no-underline shadow-2xs transition-colors hover:border-zinc-900 hover:bg-zinc-50',
              (loading || !googleConfigured) && 'opacity-55 pointer-events-none',
            )}
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path
                fill="#4285F4"
                d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
              />
              <path
                fill="#34A853"
                d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"
              />
              <path
                fill="#FBBC05"
                d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"
              />
              <path
                fill="#EA4335"
                d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
              />
            </svg>
            <span>{hydrated && loading ? 'Preparing Google Sign-In…' : 'Continue with Google'}</span>
          </a>

          <p id="login-status" role="status" aria-live="polite" className="m-0 min-h-5 text-sm text-red-700" />

          <p className="m-0 text-xs text-slate-500">
            Protected by PKCE S256 and HTTP-only session cookies. We request only{' '}
            <code>openid</code>, <code>email</code>, and <code>profile</code>.
          </p>
        </CardContent>
      </Card>
    </section>
  )
}
