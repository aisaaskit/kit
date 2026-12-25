import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type AnchorHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from 'react'

export interface RouterContextValue {
  pathname: string
  search: string
  hash: string
  navigate: (to: string, opts?: { replace?: boolean }) => void
}

const RouterContext = createContext<RouterContextValue>({
  pathname: '/',
  search: '',
  hash: '',
  navigate: () => {},
})

function normalizePathname(raw: string): string {
  if (!raw || raw === '/') return '/'
  return raw.replace(/\/+$/, '') || '/'
}

function readLocation(initialPathname?: string) {
  if (typeof window === 'undefined') {
    return {
      pathname: normalizePathname(initialPathname ?? '/'),
      search: '',
      hash: '',
    }
  }
  return {
    pathname: normalizePathname(initialPathname ?? window.location.pathname),
    search: initialPathname ? '' : window.location.search,
    hash: initialPathname ? '' : window.location.hash,
  }
}

export function RouterProvider({
  children,
  initialPathname,
}: {
  children: ReactNode
  initialPathname?: string
}) {
  const [loc, setLoc] = useState(() => readLocation(initialPathname))

  useEffect(() => {
    const onPopState = () => setLoc(readLocation())
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const navigate = useCallback((to: string, opts?: { replace?: boolean }) => {
    if (typeof window === 'undefined') return
    const url = new URL(to, window.location.origin)
    if (url.origin !== window.location.origin) {
      window.location.assign(url.href)
      return
    }
    const nextUrl = `${url.pathname}${url.search}${url.hash}`
    if (opts?.replace) {
      window.history.replaceState(null, '', nextUrl)
    } else {
      window.history.pushState(null, '', nextUrl)
    }
    setLoc({
      pathname: normalizePathname(url.pathname),
      search: url.search,
      hash: url.hash,
    })
    if (url.hash) {
      const target = document.getElementById(url.hash.slice(1))
      if (target) {
        target.scrollIntoView()
        return
      }
    }
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
  }, [])

  const value = useMemo(
    () => ({ ...loc, navigate }),
    [loc, navigate],
  )

  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>
}

export function useRouter(): RouterContextValue {
  return useContext(RouterContext)
}

export interface LinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  to: string
  replace?: boolean
}

export function Link({ to, replace, onClick, target, ...rest }: LinkProps) {
  const { navigate } = useRouter()

  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e)
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey ||
      (target && target !== '_self') ||
      to.startsWith('/api/') ||
      to.startsWith('http://') ||
      to.startsWith('https://') ||
      to.endsWith('.txt') ||
      to.endsWith('.xml')
    ) {
      return
    }
    e.preventDefault()
    navigate(to, { replace })
  }

  return <a href={to} target={target} onClick={handleClick} {...rest} />
}
