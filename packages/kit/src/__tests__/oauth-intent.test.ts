import { describe, expect, it } from 'vitest'
import {
  OAUTH_INTENT_PARAM,
  buildOAuthRedirectWithIntentUrl,
  createOAuthIntentManager,
  sanitizeOAuthReturnPath,
  type OAuthIntentStorageLike,
} from '../oauth-intent.js'

function createMemoryStorage(): OAuthIntentStorageLike {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
    removeItem(key: string) {
      map.delete(key)
    },
  }
}

describe('@aisaaskit/kit/oauth-intent', () => {
  it('sanitizes return paths strictly and blocks open redirects & dangerous schemes', () => {
    expect(sanitizeOAuthReturnPath('/tool?mode=detailed#top')).toBe('/tool?mode=detailed#top')
    expect(sanitizeOAuthReturnPath('https://evil.example/steal')).toBe('/')
    expect(sanitizeOAuthReturnPath('//evil.example/steal')).toBe('/')
    expect(sanitizeOAuthReturnPath('javascript:alert(1)')).toBe('/')
    expect(sanitizeOAuthReturnPath('/good\r\nSet-Cookie: evil=1')).toBe('/')
    expect(sanitizeOAuthReturnPath('/\\evil.com', '/fallback')).toBe('/fallback')
    expect(sanitizeOAuthReturnPath('', '/home')).toBe('/home')
  })

  it('builds OAuth redirect URL with intent_resume preserving existing query params', () => {
    const url = buildOAuthRedirectWithIntentUrl(
      '/api/auth/google',
      '/tool?mode=detailed&lang=en#editor',
      'int_123',
    )
    expect(OAUTH_INTENT_PARAM).toBe('intent_resume')
    const parsed = new URL(url, 'https://app.example.com')
    expect(parsed.pathname).toBe('/api/auth/google')
    const next = parsed.searchParams.get('next')
    expect(next).toBe('/tool?mode=detailed&lang=en&intent_resume=int_123#editor')
  })

  it('captures, peeks, consumes once from URL, strips intent_resume, enforces TTL & maxBytes, and stays SSR-safe', () => {
    let nowMs = 1_700_000_000_000
    const storage = createMemoryStorage()
    const mgr = createOAuthIntentManager({
      storage,
      now: () => nowMs,
      maxBytes: 1024,
      defaultTtlMs: 60_000,
    })

    const captured = mgr.capture({
      action: 'export_pdf',
      draft: { input: '# My Draft', mode: 'detailed' },
      returnPath: '/workbench?tab=report',
      oauthEntryPath: '/api/auth/google',
      metadata: { source: 'export_button' },
    })

    expect(captured.intent.action).toBe('export_pdf')
    expect(captured.resumeReturnPath).toContain(`intent_resume=${captured.intent.id}`)
    expect(captured.redirectUrl).toContain('/api/auth/google?next=')

    // Peek does not remove
    expect(mgr.peek(captured.intent.id)?.draft).toEqual({ input: '# My Draft', mode: 'detailed' })
    expect(mgr.peek()?.id).toBe(captured.intent.id)

    // consumeFromUrl recovers draft once and cleans intent_resume param
    const resumed = mgr.consumeFromUrl(
      `https://app.example.com/workbench?tab=report&intent_resume=${captured.intent.id}#panel`,
    )
    expect(resumed.intent?.action).toBe('export_pdf')
    expect(resumed.intent?.draft).toEqual({ input: '# My Draft', mode: 'detailed' })
    expect(resumed.cleanedUrl).toBe('/workbench?tab=report#panel')

    // Second consume returns null (one-time recovery)
    expect(mgr.consume(captured.intent.id)).toBeNull()

    // TTL expiry returns null and gets purged on next capture
    const expiring = mgr.capture({
      action: 'save_draft',
      draft: { text: 'temp' },
      ttlMs: 5_000,
    })
    nowMs += 10_000
    expect(mgr.peek(expiring.intent.id)).toBeNull()
    expect(mgr.consume(expiring.intent.id)).toBeNull()

    // Max bytes guard rejects oversized draft
    expect(() =>
      mgr.capture({
        action: 'huge_draft',
        draft: { blob: 'x'.repeat(2048) },
      }),
    ).toThrow(/size|bytes|exceed/i)

    // SSR / null storage never crashes
    const ssrMgr = createOAuthIntentManager({ storage: null })
    const ssrCap = ssrMgr.capture({ action: 'ssr_test', draft: { a: 1 } })
    expect(ssrCap.intent.action).toBe('ssr_test')
    expect(ssrMgr.consume(ssrCap.intent.id)).toBeNull()
    expect(ssrMgr.consumeFromUrl('/tool?intent_resume=abc')).toEqual({
      intent: null,
      intentId: 'abc',
      cleanedUrl: '/tool',
    })
  })
})
