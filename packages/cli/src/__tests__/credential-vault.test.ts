import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearVaultCredentialCache, resolveVaultCredentials } from '../core/credential-vault.js'

describe('CLI Credential Vault (Vault-first resolution)', () => {
  afterEach(() => {
    clearVaultCredentialCache()
  })

  it('resolves decrypted platform credentials from Control Plane /v1/control/credentials/resolve', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      expect(url).toContain('/v1/control/credentials/resolve')
      expect(init?.method).toBe('POST')
      return new Response(
        JSON.stringify({
          ok: true,
          source: 'credential_vault',
          count: 1,
          credentials: {
            openseo_api_key: {
              cred_key: 'openseo_api_key',
              source: 'database',
              status: 'healthy',
              payload: { value: 'oseo_test_1234', base_url: 'https://openseo.example.test' },
              env_vars: {
                OPENSEO_API_KEY: 'oseo_test_1234',
                OPENSEO_BASE_URL: 'https://openseo.example.test',
                OPENSEO_API_URL: 'https://openseo.example.test',
              },
            },
          },
          env_vars: {
            OPENSEO_API_KEY: 'oseo_test_1234',
            OPENSEO_BASE_URL: 'https://openseo.example.test',
            OPENSEO_API_URL: 'https://openseo.example.test',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const res = await resolveVaultCredentials({
      keys: ['openseo_api_key'],
      env: 'production',
      consoleOpts: {
        url: 'https://console.aisaaskit.app',
        token: 'tok-admin',
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    expect(res?.ok).toBe(true)
    expect(res?.env_vars.OPENSEO_API_KEY).toBe('oseo_test_1234')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Second call uses in-memory cache
    const cached = await resolveVaultCredentials({
      keys: ['openseo_api_key'],
      env: 'production',
      consoleOpts: {
        url: 'https://console.aisaaskit.app',
        token: 'tok-admin',
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(cached?.env_vars.OPENSEO_API_KEY).toBe('oseo_test_1234')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
