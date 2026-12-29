import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../../../..')

describe('TK-a8d5125480bd: tool-first AccountPage renders dynamic auth_provider label', () => {
  const accountPagePath = resolve(ROOT, 'templates/tool-first/web/src/pages/AccountPage.tsx')
  const authLibPath = resolve(ROOT, 'templates/tool-first/web/src/lib/auth.tsx')

  it('AccountPage derives auth_provider from /api/account/me and /api/auth/status instead of hardcoding Google OAuth', () => {
    const src = readFileSync(accountPagePath, 'utf8')
    expect(src).toContain('auth_provider')
    expect(src).toContain('Authenticated via Google OAuth 2.0')
    expect(src).toContain('Authenticated via Email Magic Link')
    expect(src).toContain('Sandbox QA Session')
    expect(src).toContain('formatAuthProviderLabel')
    // Must not render the static literal unconditionally in JSX
    expect(src).not.toMatch(/>\s*Authenticated via Google OAuth 2\.0\s*</)
    // Fallback email text must not claim Google unconditionally
    expect(src).not.toContain("const email = me?.profile?.email || 'Signed-in Google Account'")
  })

  it('tool-first auth.tsx types expose auth_provider on AccountInfo and AuthStatusPayload', () => {
    const src = readFileSync(authLibPath, 'utf8')
    expect(src).toMatch(/interface AccountInfo[\s\S]*?auth_provider\?:/)
    expect(src).toMatch(/interface AuthStatusPayload[\s\S]*?auth_provider\?:/)
  })
})
