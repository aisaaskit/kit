import { useEffect, useState, type FormEvent } from 'react'
import { Badge } from '../components/ui/badge'
import { Button, buttonClasses } from '../components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card'
import { Input } from '../components/ui/input'
import { useAuth } from '../lib/auth'
import { Link } from '../lib/router'
import { getTrackerRequestHeaders } from '../lib/tracker'

interface OrderRecord {
  id: string
  plan?: string
  provider?: string
  amount_cents?: number
  currency?: string
  status?: string
  created_at?: string
}

interface AccountMeResponse {
  pro?: boolean
  active_plan?: string | null
  profile?: {
    email?: string | null
    display_name?: string | null
    company_name?: string | null
    avatar_url?: string | null
  }
  orders?: OrderRecord[]
}

export function AccountPage() {
  const { authenticated, loading: authLoading, signOut, refresh } = useAuth()
  const [meLoading, setMeLoading] = useState(true)
  const [me, setMe] = useState<AccountMeResponse | null>(null)
  const [displayName, setDisplayName] = useState('')
  const [companyName, setCompanyName] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveStatus, setSaveStatus] = useState('')

  useEffect(() => {
    if (authLoading) return
    if (!authenticated) {
      setMe(null)
      setMeLoading(false)
      return
    }
    let cancelled = false
    setMeLoading(true)
    fetch('/api/account/me', {
      headers: getTrackerRequestHeaders(),
      credentials: 'same-origin',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: AccountMeResponse | null) => {
        if (cancelled) return
        setMe(data)
        setDisplayName(data?.profile?.display_name || '')
        setCompanyName(data?.profile?.company_name || '')
      })
      .catch(() => {
        if (!cancelled) setMe(null)
      })
      .finally(() => {
        if (!cancelled) setMeLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [authenticated, authLoading])

  const handleSaveProfile = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault()
    setSaving(true)
    setSaveStatus('')
    try {
      const res = await fetch('/api/account/profile', {
        method: 'PATCH',
        headers: getTrackerRequestHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({
          display_name: displayName.trim(),
          company_name: companyName.trim(),
        }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        error?: string
      }
      if (!res.ok || !data.ok) {
        setSaveStatus(data.error || `Failed to save profile (HTTP ${res.status}).`)
        return
      }
      setSaveStatus('Profile saved.')
      await refresh()
    } catch {
      setSaveStatus('Network error saving profile.')
    } finally {
      setSaving(false)
    }
  }

  const isLoading = authLoading || (authenticated && meLoading)
  const isPro = Boolean(me?.pro)
  const email = me?.profile?.email || 'Signed-in Google Account'
  const avatarUrl = me?.profile?.avatar_url || ''
  const [avatarFailed, setAvatarFailed] = useState(false)
  const initials = (displayName || email).slice(0, 1).toUpperCase() || 'U'
  const orders = Array.isArray(me?.orders) ? me.orders : []

  useEffect(() => {
    setAvatarFailed(false)
  }, [avatarUrl])

  return (
    <article>
      <header className="mb-6">
        <h1 className="m-0 mb-2 text-3xl font-bold tracking-tight text-slate-950">
          Account Center
        </h1>
        <p className="m-0 text-slate-600">
          Manage your profile details, current plan, and billing receipts.
        </p>
      </header>

      {isLoading ? (
        <Card id="account-loading">
          <CardContent className="pt-6">
            <p className="m-0 text-sm text-slate-600">Checking your session…</p>
          </CardContent>
        </Card>
      ) : !authenticated ? (
        <Card id="account-guest">
          <CardHeader>
            <CardTitle>Sign in to view your account</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="m-0 mb-5 text-sm text-slate-600">
              Sign in with your Google account to edit your profile, view billing orders, and access Pro features.
            </p>
            <div className="flex flex-wrap gap-3">
              <Link to="/login?next=%2Faccount" className={buttonClasses('default', 'md')}>
                Continue with Google
              </Link>
              <Link to="/" className={buttonClasses('outline', 'md')}>
                Back to Tool
              </Link>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div id="account-member" className="space-y-5">
          <Card>
            <CardContent className="flex flex-wrap items-center justify-between gap-4 pt-6">
              <div className="flex items-center gap-4 min-w-0">
                {avatarUrl && !avatarFailed ? (
                  <img
                    id="profile-avatar"
                    src={avatarUrl}
                    alt="Account avatar"
                    width={52}
                    height={52}
                    referrerPolicy="no-referrer"
                    onError={() => setAvatarFailed(true)}
                    className="h-13 w-13 rounded-full border border-slate-200 object-cover shrink-0"
                  />
                ) : (
                  <span
                    id="profile-avatar-fallback"
                    aria-hidden="true"
                    className="inline-flex h-13 w-13 shrink-0 items-center justify-center rounded-full border border-zinc-200 bg-zinc-100 text-lg font-bold text-zinc-900"
                  >
                    {initials}
                  </span>
                )}
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong id="profile-email" className="truncate text-base font-semibold text-slate-950">
                      {email}
                    </strong>
                    <Badge
                      id="account-plan-badge"
                      data-tier={isPro ? 'pro' : 'free'}
                      variant={isPro ? 'default' : 'secondary'}
                    >
                      {isPro ? 'Pro Plan' : 'Free Plan'}
                    </Badge>
                  </div>
                  <p className="m-0 mt-0.5 text-xs text-slate-500">
                    Authenticated via Google OAuth 2.0
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <Link to="/billing" className={buttonClasses('outline', 'md')}>
                  Manage Billing
                </Link>
                <Button
                  id="sign-out-btn"
                  variant="destructive"
                  onClick={() => void signOut()}
                >
                  Sign Out
                </Button>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Profile Details</CardTitle>
            </CardHeader>
            <CardContent>
              <form id="profile-form" onSubmit={handleSaveProfile} className="space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <label className="flex flex-col gap-1.5 text-sm font-semibold text-slate-800">
                    <span>Display Name</span>
                    <Input
                      id="profile-display-name"
                      name="display_name"
                      type="text"
                      maxLength={120}
                      placeholder="Your name"
                      autoComplete="name"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5 text-sm font-semibold text-slate-800">
                    <span>Company / Team</span>
                    <Input
                      id="profile-company-name"
                      name="company_name"
                      type="text"
                      maxLength={120}
                      placeholder="Company or studio name"
                      autoComplete="organization"
                      value={companyName}
                      onChange={(e) => setCompanyName(e.target.value)}
                    />
                  </label>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <Button id="save-profile-btn" type="submit" disabled={saving}>
                    {saving ? 'Saving…' : 'Save Profile'}
                  </Button>
                  <span
                    id="profile-save-status"
                    role="status"
                    aria-live="polite"
                    className="text-sm text-slate-600"
                  >
                    {saveStatus}
                  </span>
                </div>
              </form>
            </CardContent>
          </Card>

          <Card id="orders-section">
            <CardHeader className="flex flex-row items-center justify-between gap-3">
              <CardTitle>Billing Orders</CardTitle>
              <Link to="/billing" className="text-sm font-semibold text-zinc-900 no-underline hover:underline">
                View plans →
              </Link>
            </CardHeader>
            <CardContent>
              {orders.length === 0 ? (
                <p id="orders-empty" className="m-0 text-sm text-slate-600">
                  No orders recorded yet.
                </p>
              ) : (
                <div id="orders-table-wrap" className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-sm">
                    <thead className="bg-slate-50 text-slate-700">
                      <tr>
                        <th className="border-b border-slate-200 px-3 py-2 font-semibold">Order ID</th>
                        <th className="border-b border-slate-200 px-3 py-2 font-semibold">Plan</th>
                        <th className="border-b border-slate-200 px-3 py-2 font-semibold">Provider</th>
                        <th className="border-b border-slate-200 px-3 py-2 font-semibold">Amount</th>
                        <th className="border-b border-slate-200 px-3 py-2 font-semibold">Status</th>
                        <th className="border-b border-slate-200 px-3 py-2 font-semibold">Date</th>
                      </tr>
                    </thead>
                    <tbody id="orders-tbody">
                      {orders.map((order) => (
                        <tr key={order.id} className="border-b border-slate-100 last:border-b-0">
                          <td className="px-3 py-2 font-mono text-xs text-slate-700">{order.id}</td>
                          <td className="px-3 py-2 text-slate-900">{order.plan || 'pro'}</td>
                          <td className="px-3 py-2 text-slate-600">{order.provider || 'paddle'}</td>
                          <td className="px-3 py-2 text-zinc-900 tabular-nums">
                            {typeof order.amount_cents === 'number'
                              ? `$${(order.amount_cents / 100).toFixed(2)}`
                              : '—'}
                          </td>
                          <td className="px-3 py-2">
                            <Badge variant={order.status === 'paid' ? 'success' : 'secondary'}>
                              {order.status || 'unknown'}
                            </Badge>
                          </td>
                          <td className="px-3 py-2 text-xs text-slate-500">
                            {order.created_at ? new Date(order.created_at).toLocaleDateString() : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </article>
  )
}
