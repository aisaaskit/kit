import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { getTrackerRequestHeaders } from './tracker'

const NAV_AUTH_CACHE_KEY = 'aisaas_nav_auth_v1'
const NAV_AUTH_CACHE_TTL_MS = 10 * 60 * 1000

export interface PlanInfo {
  id: string
  label?: string
  configured?: boolean
  mode?: string
  interval?: string
  amount_cents?: number
  credits?: number
  repeatable?: boolean
  grants_pro?: boolean
}

export interface AccountInfo {
  id?: string
  email?: string | null
  display_name?: string | null
  company_name?: string | null
  avatar_url?: string | null
  pro?: boolean
  active_plan?: string | null
  auth_provider?: string | null
}

export interface AuthStatusPayload {
  authenticated?: boolean
  signedIn?: boolean
  environment?: string
  auth_provider?: string | null
  google_oauth_configured?: boolean
  google?: boolean
  paddle?: boolean
  paddle_env?: string
  local?: boolean
  billing?: boolean
  pro?: boolean
  active_plan?: string | null
  account?: AccountInfo | null
  available_plans?: PlanInfo[]
}

interface CachedNavAuth {
  authenticated: boolean
  displayName: string
  isPro: boolean
  ts: number
}

function readMpUiCookie(): CachedNavAuth | null {
  try {
    if (typeof document === 'undefined' || !document.cookie) return null
    for (const part of document.cookie.split(';')) {
      const idx = part.indexOf('=')
      if (idx === -1) continue
      if (part.slice(0, idx).trim() !== 'mp_ui') continue
      const raw = decodeURIComponent(part.slice(idx + 1).trim())
      if (!raw) return null
      const parsed = JSON.parse(raw) as { n?: unknown; p?: unknown }
      if (typeof parsed !== 'object' || parsed === null) return null
      return {
        authenticated: true,
        displayName:
          typeof parsed.n === 'string' && parsed.n.trim() ? parsed.n.trim() : 'Account',
        isPro: Boolean(parsed.p),
        ts: Date.now(),
      }
    }
    return null
  } catch {
    return null
  }
}

function readInitialAuthCache(): CachedNavAuth | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(NAV_AUTH_CACHE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<CachedNavAuth>
        if (
          parsed &&
          parsed.authenticated === true &&
          typeof parsed.ts === 'number' &&
          Date.now() - parsed.ts <= NAV_AUTH_CACHE_TTL_MS
        ) {
          return {
            authenticated: true,
            displayName:
              typeof parsed.displayName === 'string' && parsed.displayName.trim()
                ? parsed.displayName.trim()
                : 'Account',
            isPro: Boolean(parsed.isPro),
            ts: parsed.ts,
          }
        }
      }
    }
  } catch {
    // Ignore storage errors in private browsing
  }
  return readMpUiCookie()
}

function writeAuthCache(status: AuthStatusPayload | null): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    const isAuth = Boolean(status?.authenticated ?? status?.signedIn)
    if (isAuth) {
      const displayName =
        status?.account?.display_name || status?.account?.email || 'Account'
      const isPro = Boolean(status?.pro ?? status?.account?.pro)
      window.localStorage.setItem(
        NAV_AUTH_CACHE_KEY,
        JSON.stringify({
          authenticated: true,
          displayName,
          isPro,
          ts: Date.now(),
        } satisfies CachedNavAuth),
      )
    } else {
      window.localStorage.removeItem(NAV_AUTH_CACHE_KEY)
    }
  } catch {
    // Ignore storage errors
  }
}

function clearAuthCache(): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(NAV_AUTH_CACHE_KEY)
    }
    if (typeof document !== 'undefined') {
      document.cookie = 'mp_ui=; Max-Age=0; Path=/'
    }
  } catch {
    // Ignore errors
  }
}

export interface AuthContextValue {
  status: AuthStatusPayload | null
  loading: boolean
  ready: boolean
  authenticated: boolean
  pro: boolean
  displayName: string
  activePlan: string | null
  account: AccountInfo | null
  availablePlans: PlanInfo[]
  environment: string
  googleConfigured: boolean
  paddleConfigured: boolean
  localMode: boolean
  billingEnabled: boolean
  refresh: () => Promise<AuthStatusPayload | null>
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue>({
  status: null,
  loading: true,
  ready: false,
  authenticated: false,
  pro: false,
  displayName: 'Account',
  activePlan: null,
  account: null,
  availablePlans: [],
  environment: 'local',
  googleConfigured: false,
  paddleConfigured: false,
  localMode: false,
  billingEnabled: false,
  refresh: async () => null,
  signOut: async () => {},
})

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export function AuthProvider({ children }: { children: ReactNode }) {
  // Hydrate cleanly when #root contains prerendered SSR DOM, then apply cached mp_ui / localStorage
  // synchronously before browser paint via useIsomorphicLayoutEffect -> zero hydration mismatch & zero flash.
  const [cached, setCached] = useState<CachedNavAuth | null>(() => {
    if (typeof document !== 'undefined' && document.getElementById('root')?.firstElementChild) {
      return null
    }
    return readInitialAuthCache()
  })
  const [status, setStatus] = useState<AuthStatusPayload | null>(null)
  const [loading, setLoading] = useState(true)

  useIsomorphicLayoutEffect(() => {
    const initial = readInitialAuthCache()
    if (initial) {
      setCached(initial)
    }
  }, [])

  const refresh = useCallback(async (): Promise<AuthStatusPayload | null> => {
    try {
      const res = await fetch('/api/auth/status', {
        headers: getTrackerRequestHeaders(),
        credentials: 'same-origin',
      })
      if (!res.ok) {
        setLoading(false)
        return null
      }
      const data = (await res.json()) as AuthStatusPayload
      setStatus(data)
      writeAuthCache(data)
      setCached(readInitialAuthCache())
      setLoading(false)
      return data
    } catch {
      setLoading(false)
      return null
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const signOut = useCallback(async () => {
    clearAuthCache()
    setCached(null)
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: getTrackerRequestHeaders(),
        credentials: 'same-origin',
      })
    } finally {
      await refresh()
    }
  }, [refresh])

  const value = useMemo<AuthContextValue>(() => {
    const hasLive = status !== null
    const authenticated = hasLive
      ? Boolean(status.authenticated ?? status.signedIn)
      : Boolean(cached?.authenticated)
    const pro = hasLive
      ? Boolean(status.pro ?? status.account?.pro)
      : Boolean(cached?.isPro)
    const displayName = hasLive
      ? status.account?.display_name || status.account?.email || 'Account'
      : cached?.displayName || 'Account'
    const activePlan =
      status?.active_plan ?? status?.account?.active_plan ?? null

    return {
      status,
      loading,
      ready: hasLive || cached !== null,
      authenticated,
      pro,
      displayName,
      activePlan,
      account: status?.account ?? null,
      availablePlans: Array.isArray(status?.available_plans) ? status.available_plans : [],
      environment: status?.environment ?? 'local',
      googleConfigured: Boolean(status?.google_oauth_configured ?? status?.google),
      paddleConfigured: Boolean(status?.paddle),
      localMode: Boolean(status?.local),
      billingEnabled: Boolean(status?.billing),
      refresh,
      signOut,
    }
  }, [status, cached, loading, refresh, signOut])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  return useContext(AuthContext)
}
