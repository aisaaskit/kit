import { useState } from 'react'
import { useAuth } from '../lib/auth'
import { Link } from '../lib/router'
import { getTrackerRequestHeaders, tracker } from '../lib/tracker'
import { Button, buttonClasses } from './ui/button'
import { Input } from './ui/input'

export interface WorkspaceProps {
  lastAnalysis: { input: string; mode: 'quick' | 'detailed' } | null
}

export function Workspace({ lastAnalysis }: WorkspaceProps) {
  const { authenticated, pro, localMode, googleConfigured, paddleConfigured, billingEnabled, loading, refresh } =
    useAuth()
  const [accessKey, setAccessKey] = useState('')
  const [issuedSecret, setIssuedSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function api(path: string, body?: unknown) {
    const res = await fetch('/api/' + path, {
      method: body !== undefined ? 'POST' : 'GET',
      headers: getTrackerRequestHeaders(),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    })
    if (!res.ok) {
      throw Error(`Request declined (${res.status}). Check your key or service configuration.`)
    }
    return path === 'billing/export' ? res.blob() : res.json()
  }

  const runAction = async (
    action: 'register' | 'login' | 'logout' | 'upgrade' | 'checkout' | 'export',
  ) => {
    setBusy(true)
    setError('')
    try {
      if (action === 'export') {
        if (!lastAnalysis) throw Error('Analyze your draft before exporting.')
        const blob = (await api('billing/export', lastAnalysis)) as Blob
        const link = document.createElement('a')
        link.href = URL.createObjectURL(blob)
        link.download = 'report.csv'
        link.click()
        window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
        return
      }
      const route =
        action === 'upgrade'
          ? 'billing/demo'
          : action === 'checkout'
            ? 'billing/checkout'
            : `auth/${action}`
      const res = (await api(
        route,
        action === 'login' ? { key: accessKey.trim() } : {},
      )) as { url?: string; key?: string }
      if (action === 'checkout' && res.url) {
        window.location.assign(res.url)
        return
      }
      if (action !== 'upgrade') {
        setAccessKey('')
        setIssuedSecret(res.key || '')
      }
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const statusText = loading
    ? 'Loading account…'
    : pro
      ? 'Pro account · Analyze a draft to download your score and word count.'
      : authenticated
        ? 'Free account'
        : localMode
          ? 'Local trial · Create an account to try CSV exports. No real payments.'
          : googleConfigured
            ? 'Sign in to access your reports.'
            : 'Upgrade to Pro for unlimited CSV report exports and saved account history.'

  return (
    <section
      id="workspace"
      className="rounded-xl border border-zinc-200 bg-white p-6 shadow-2xs"
    >
      <h2 className="m-0 mb-1.5 text-lg font-semibold tracking-tight text-zinc-950">
        Export a report
      </h2>
      <p id="access-status" aria-live="polite" className="m-0 mb-4 text-sm text-zinc-600">
        {statusText}
      </p>

      <div className="flex min-h-[36px] flex-wrap items-center gap-2">
        {!authenticated && localMode && (
          <div id="guest" className="flex flex-wrap items-center gap-2">
            <Button id="register" disabled={busy} onClick={() => void runAction('register')}>
              Create test account
            </Button>
            <Input
              id="key"
              aria-label="Access key"
              type="password"
              placeholder="Existing access key"
              autoComplete="off"
              value={accessKey}
              onChange={(e) => setAccessKey(e.target.value)}
              className="max-w-xs"
            />
            <Button
              id="login"
              variant="outline"
              disabled={busy}
              onClick={() => void runAction('login')}
            >
              Sign in
            </Button>
          </div>
        )}

        {!authenticated && googleConfigured && (
          <a
            id="google"
            href={`/api/auth/google?visitor=${encodeURIComponent(tracker.visitorId)}`}
            className={buttonClasses('default', 'md')}
          >
            Sign in with Google
          </a>
        )}

        {!loading && !authenticated && !localMode && !googleConfigured && (
          <Link to="/billing" className={buttonClasses('default', 'md')}>
            View Pro Plans
          </Link>
        )}

        {authenticated && (
          <div id="member" className="flex flex-wrap items-center gap-2">
            {billingEnabled && !pro && localMode && (
              <Button id="upgrade" disabled={busy} onClick={() => void runAction('upgrade')}>
                Simulate upgrade · no charge
              </Button>
            )}
            {billingEnabled && !pro && paddleConfigured && !localMode && (
              <Button id="checkout" disabled={busy} onClick={() => void runAction('checkout')}>
                Open Paddle checkout
              </Button>
            )}
            {billingEnabled && pro && (
              <Button id="export" disabled={busy} onClick={() => void runAction('export')}>
                Download CSV
              </Button>
            )}
            <Button
              id="logout"
              variant="outline"
              disabled={busy}
              onClick={() => void runAction('logout')}
            >
              Sign out
            </Button>
          </div>
        )}
      </div>

      {issuedSecret && (
        <p id="key-message" className="mt-3 mb-0 text-sm text-zinc-800 break-all">
          Save this private access key now.{' '}
          <code id="secret" className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs">
            {issuedSecret}
          </code>
        </p>
      )}

      {error && (
        <p role="alert" id="account-error" className="mt-3 mb-0 text-sm font-medium text-rose-700">
          {error}
        </p>
      )}
    </section>
  )
}
