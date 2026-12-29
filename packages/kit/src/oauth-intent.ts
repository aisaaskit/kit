import { AisaasError } from '@aisaaskit/core'
import { base64UrlEncodeBytes } from './_crypto.js'

/**
 * `@aisaaskit/kit/oauth-intent` — Cross-OAuth draft & intent recovery primitive.
 *
 * Captures in-progress tool drafts and post-auth actions before redirecting to
 * an OAuth provider (e.g. Google Sign-In), encodes a safe `intent_resume` token
 * into the sanitized `next` return URL, and recovers/cleans it once after OAuth.
 *
 * Pure Web API — 100% SSR-safe (`typeof window !== 'undefined'` guarded).
 */

export const OAUTH_INTENT_PARAM = 'intent_resume'
export const DEFAULT_OAUTH_INTENT_TTL_MS = 15 * 60 * 1000
export const DEFAULT_OAUTH_INTENT_MAX_BYTES = 64 * 1024
export const DEFAULT_OAUTH_INTENT_STORAGE_PREFIX = 'aisaas:oauth_intent:'

const LATEST_POINTER_SUFFIX = '__latest'
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const textEncoder = new TextEncoder()

export interface OAuthIntentStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  key?(index: number): string | null
  readonly length?: number
}

export interface PendingOAuthIntent<TDraft = Record<string, unknown>> {
  id: string
  action: string
  draft: TDraft
  returnPath: string
  createdAt: number
  expiresAt: number
  metadata?: Record<string, unknown>
}

export interface CaptureOAuthIntentInput<TDraft = Record<string, unknown>> {
  action: string
  draft: TDraft
  returnPath?: string
  oauthEntryPath?: string
  ttlMs?: number
  metadata?: Record<string, unknown>
}

export interface CapturedOAuthIntentResult<TDraft = Record<string, unknown>> {
  intent: PendingOAuthIntent<TDraft>
  redirectUrl: string
  resumeReturnPath: string
}

export interface ConsumedOAuthIntentFromUrlResult<TDraft = Record<string, unknown>> {
  intent: PendingOAuthIntent<TDraft> | null
  intentId: string | null
  cleanedUrl: string
}

export interface BuildOAuthRedirectWithIntentOptions {
  nextParamName?: string
  intentParamName?: string
}

export interface OAuthIntentManagerOptions {
  storage?: OAuthIntentStorageLike | null
  storagePrefix?: string
  defaultOAuthEntryPath?: string
  nextParamName?: string
  intentParamName?: string
  defaultTtlMs?: number
  maxBytes?: number
  now?: () => number
  generateId?: () => string
}

export interface OAuthIntentManager {
  capture<TDraft = Record<string, unknown>>(
    input: CaptureOAuthIntentInput<TDraft>,
  ): CapturedOAuthIntentResult<TDraft>
  peek<TDraft = Record<string, unknown>>(intentId?: string): PendingOAuthIntent<TDraft> | null
  consume<TDraft = Record<string, unknown>>(intentId?: string): PendingOAuthIntent<TDraft> | null
  consumeFromUrl<TDraft = Record<string, unknown>>(
    urlOrLocation:
      | string
      | URL
      | { href?: string; pathname?: string; search?: string; hash?: string },
  ): ConsumedOAuthIntentFromUrlResult<TDraft>
  clear(intentId?: string): void
}

function generateDefaultIntentId(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return `int_${base64UrlEncodeBytes(bytes)}`
}

/**
 * Strictly validates and normalizes an OAuth return path.
 * Allows only relative paths starting with a single `/` (blocks `//`, `http:`,
 * `https:`, `javascript:`, backslashes, and control characters).
 */
export function sanitizeOAuthReturnPath(
  path: string | null | undefined,
  fallback = '/',
): string {
  const safeFallback =
    typeof fallback === 'string' &&
    fallback.startsWith('/') &&
    !fallback.startsWith('//') &&
    !fallback.includes('\\') &&
    !CONTROL_CHAR_RE.test(fallback)
      ? fallback
      : '/'

  if (typeof path !== 'string') return safeFallback
  const trimmed = path.trim()
  if (!trimmed) return safeFallback
  if (CONTROL_CHAR_RE.test(trimmed)) return safeFallback
  if (trimmed.includes('\\')) return safeFallback
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return safeFallback

  try {
    const parsed = new URL(trimmed, 'https://intent.internal')
    if (parsed.origin !== 'https://intent.internal') {
      return safeFallback
    }
    const result = `${parsed.pathname}${parsed.search}${parsed.hash}`
    if (!result.startsWith('/') || result.startsWith('//')) {
      return safeFallback
    }
    return result
  } catch {
    return safeFallback
  }
}

/**
 * Builds a safe OAuth entry URL (e.g. `/api/auth/google?next=%2Ftool%3Fintent_resume%3D<id>`)
 * while preserving any existing query parameters and hash fragment on `returnPath`.
 */
export function buildOAuthRedirectWithIntentUrl(
  oauthEntryPath: string,
  returnPath: string,
  intentId: string,
  opts: BuildOAuthRedirectWithIntentOptions = {},
): string {
  const safeEntry = sanitizeOAuthReturnPath(oauthEntryPath, '/api/auth/google')
  const safeReturn = sanitizeOAuthReturnPath(returnPath, '/')
  const nextParamName = opts.nextParamName?.trim() || 'next'
  const intentParamName = opts.intentParamName?.trim() || OAUTH_INTENT_PARAM

  const returnUrl = new URL(safeReturn, 'https://intent.internal')
  if (intentId.trim()) {
    returnUrl.searchParams.set(intentParamName, intentId.trim())
  }
  const resumeReturnPath = `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`

  const entryUrl = new URL(safeEntry, 'https://intent.internal')
  entryUrl.searchParams.set(nextParamName, resumeReturnPath)
  return `${entryUrl.pathname}${entryUrl.search}${entryUrl.hash}`
}

function tryUseStorage(candidate: OAuthIntentStorageLike | undefined): OAuthIntentStorageLike | null {
  if (!candidate) return null
  try {
    const probeKey = '__aisaas_intent_probe__'
    candidate.setItem(probeKey, '1')
    candidate.removeItem(probeKey)
    return candidate
  } catch {
    return null
  }
}

function resolveBrowserStorage(): OAuthIntentStorageLike | null {
  if (typeof window === 'undefined') return null
  try {
    const ss = tryUseStorage(window.sessionStorage)
    if (ss) return ss
  } catch {
    // sessionStorage unavailable (e.g. restricted sandbox)
  }
  try {
    const ls = tryUseStorage(window.localStorage)
    if (ls) return ls
  } catch {
    // localStorage unavailable
  }
  return null
}

function parseUrlInput(
  urlOrLocation:
    | string
    | URL
    | { href?: string; pathname?: string; search?: string; hash?: string },
): URL {
  if (urlOrLocation instanceof URL) {
    return new URL(urlOrLocation.toString())
  }
  if (typeof urlOrLocation === 'string') {
    return new URL(urlOrLocation, 'https://intent.internal')
  }
  if (typeof urlOrLocation.href === 'string' && urlOrLocation.href.trim()) {
    return new URL(urlOrLocation.href, 'https://intent.internal')
  }
  const combined = `${urlOrLocation.pathname ?? '/'}${urlOrLocation.search ?? ''}${urlOrLocation.hash ?? ''}`
  return new URL(combined, 'https://intent.internal')
}

function isPendingIntentShape(value: unknown): value is PendingOAuthIntent<unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.id === 'string' &&
    rec.id.length > 0 &&
    typeof rec.action === 'string' &&
    typeof rec.returnPath === 'string' &&
    typeof rec.createdAt === 'number' &&
    typeof rec.expiresAt === 'number'
  )
}

/**
 * Creates a storage-backed manager for preserving tool drafts & post-auth intent
 * across full-page OAuth redirects. Gracefully degrades to a no-op in SSR.
 */
export function createOAuthIntentManager(
  options: OAuthIntentManagerOptions = {},
): OAuthIntentManager {
  const storagePrefix = options.storagePrefix ?? DEFAULT_OAUTH_INTENT_STORAGE_PREFIX
  const latestKey = `${storagePrefix}${LATEST_POINTER_SUFFIX}`
  const defaultOAuthEntryPath = options.defaultOAuthEntryPath ?? '/api/auth/google'
  const nextParamName = options.nextParamName ?? 'next'
  const intentParamName = options.intentParamName ?? OAUTH_INTENT_PARAM
  const defaultTtlMs =
    typeof options.defaultTtlMs === 'number' &&
    Number.isFinite(options.defaultTtlMs) &&
    options.defaultTtlMs > 0
      ? options.defaultTtlMs
      : DEFAULT_OAUTH_INTENT_TTL_MS
  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_OAUTH_INTENT_MAX_BYTES
  const now = options.now ?? (() => Date.now())
  const generateId = options.generateId ?? generateDefaultIntentId

  const hasExplicitStorage = 'storage' in options
  const getStorage = (): OAuthIntentStorageLike | null => {
    if (hasExplicitStorage) return options.storage ?? null
    return resolveBrowserStorage()
  }

  const keyFor = (id: string) => `${storagePrefix}${id}`

  const purgeExpired = (storage: OAuthIntentStorageLike, nowMs: number): void => {
    if (typeof storage.key !== 'function' || typeof storage.length !== 'number') return
    const toRemove: string[] = []
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i)
      if (!k || !k.startsWith(storagePrefix) || k === latestKey) continue
      try {
        const raw = storage.getItem(k)
        if (!raw) continue
        const parsed: unknown = JSON.parse(raw)
        if (!isPendingIntentShape(parsed) || parsed.expiresAt <= nowMs) {
          toRemove.push(k)
        }
      } catch {
        toRemove.push(k)
      }
    }
    for (const k of toRemove) {
      try {
        storage.removeItem(k)
      } catch {
        // ignore storage errors
      }
    }
  }

  const readIntent = <TDraft>(
    intentId?: string,
    removeAfterRead = false,
  ): PendingOAuthIntent<TDraft> | null => {
    const storage = getStorage()
    if (!storage) return null
    const resolvedId = (intentId?.trim() || storage.getItem(latestKey)?.trim() || '').trim()
    if (!resolvedId) return null

    const itemKey = keyFor(resolvedId)
    let raw: string | null = null
    try {
      raw = storage.getItem(itemKey)
    } catch {
      return null
    }
    if (!raw) return null

    try {
      const parsed: unknown = JSON.parse(raw)
      if (!isPendingIntentShape(parsed)) {
        storage.removeItem(itemKey)
        return null
      }
      if (parsed.expiresAt <= now()) {
        storage.removeItem(itemKey)
        if (storage.getItem(latestKey) === resolvedId) {
          storage.removeItem(latestKey)
        }
        return null
      }
      if (removeAfterRead) {
        storage.removeItem(itemKey)
        if (storage.getItem(latestKey) === resolvedId) {
          storage.removeItem(latestKey)
        }
      }
      return parsed as PendingOAuthIntent<TDraft>
    } catch {
      try {
        storage.removeItem(itemKey)
      } catch {
        // ignore
      }
      return null
    }
  }

  return {
    capture<TDraft = Record<string, unknown>>(
      input: CaptureOAuthIntentInput<TDraft>,
    ): CapturedOAuthIntentResult<TDraft> {
      const action = typeof input.action === 'string' ? input.action.trim() : ''
      if (!action) {
        throw new AisaasError('VALIDATION_ERROR', 'OAuth intent `action` is required.')
      }

      const nowMs = now()
      const ttlMs =
        typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
          ? input.ttlMs
          : defaultTtlMs

      const browserReturnPath =
        typeof window !== 'undefined' && window.location
          ? `${window.location.pathname}${window.location.search}${window.location.hash}`
          : '/'
      const safeReturnPath = sanitizeOAuthReturnPath(input.returnPath ?? browserReturnPath, '/')

      const id = generateId()
      const intent: PendingOAuthIntent<TDraft> = {
        id,
        action,
        draft: input.draft,
        returnPath: safeReturnPath,
        createdAt: nowMs,
        expiresAt: nowMs + ttlMs,
        ...(input.metadata ? { metadata: input.metadata } : {}),
      }

      const serialized = JSON.stringify(intent)
      const byteSize = textEncoder.encode(serialized).byteLength
      if (byteSize > maxBytes) {
        throw new AisaasError(
          'VALIDATION_ERROR',
          `OAuth intent payload (${byteSize} bytes) exceeds maximum allowed size of ${maxBytes} bytes.`,
        )
      }

      const storage = getStorage()
      if (storage) {
        purgeExpired(storage, nowMs)
        try {
          storage.setItem(keyFor(id), serialized)
          storage.setItem(latestKey, id)
        } catch {
          // Graceful degradation if browser quota exceeded
        }
      }

      const returnUrl = new URL(safeReturnPath, 'https://intent.internal')
      returnUrl.searchParams.set(intentParamName, id)
      const resumeReturnPath = `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`

      const redirectUrl = buildOAuthRedirectWithIntentUrl(
        input.oauthEntryPath ?? defaultOAuthEntryPath,
        safeReturnPath,
        id,
        { nextParamName, intentParamName },
      )

      return {
        intent,
        redirectUrl,
        resumeReturnPath,
      }
    },

    peek<TDraft = Record<string, unknown>>(intentId?: string): PendingOAuthIntent<TDraft> | null {
      return readIntent<TDraft>(intentId, false)
    },

    consume<TDraft = Record<string, unknown>>(
      intentId?: string,
    ): PendingOAuthIntent<TDraft> | null {
      return readIntent<TDraft>(intentId, true)
    },

    consumeFromUrl<TDraft = Record<string, unknown>>(
      urlOrLocation:
        | string
        | URL
        | { href?: string; pathname?: string; search?: string; hash?: string },
    ): ConsumedOAuthIntentFromUrlResult<TDraft> {
      const parsed = parseUrlInput(urlOrLocation)
      const rawIntentId = parsed.searchParams.get(intentParamName)
      const intentId = rawIntentId && rawIntentId.trim() ? rawIntentId.trim() : null

      parsed.searchParams.delete(intentParamName)
      const cleanedUrl = `${parsed.pathname}${parsed.search}${parsed.hash}`

      if (!intentId) {
        return { intent: null, intentId: null, cleanedUrl }
      }

      const intent = readIntent<TDraft>(intentId, true)
      return { intent, intentId, cleanedUrl }
    },

    clear(intentId?: string): void {
      const storage = getStorage()
      if (!storage) return
      if (intentId && intentId.trim()) {
        const trimmed = intentId.trim()
        try {
          storage.removeItem(keyFor(trimmed))
          if (storage.getItem(latestKey) === trimmed) {
            storage.removeItem(latestKey)
          }
        } catch {
          // ignore
        }
        return
      }

      if (typeof storage.key === 'function' && typeof storage.length === 'number') {
        const keys: string[] = []
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i)
          if (k && k.startsWith(storagePrefix)) {
            keys.push(k)
          }
        }
        for (const k of keys) {
          try {
            storage.removeItem(k)
          } catch {
            // ignore
          }
        }
      } else {
        try {
          const latest = storage.getItem(latestKey)
          if (latest) storage.removeItem(keyFor(latest))
          storage.removeItem(latestKey)
        } catch {
          // ignore
        }
      }
    },
  }
}
