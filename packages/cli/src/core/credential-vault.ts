import { createHash } from 'node:crypto'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleTargetEnv,
  type ResolveConsoleConnectionOptions,
} from './console-client.js'

export interface ResolvedVaultCredentialItem {
  cred_key: string
  source: 'database' | 'env_secret'
  status: string
  payload: {
    value?: string
    refresh_token?: string
    client_id?: string
    client_secret?: string
    base_url?: string
  }
  env_vars: Record<string, string>
}

export interface VaultResolveResponse {
  ok: boolean
  source: 'credential_vault'
  count: number
  credentials: Record<string, ResolvedVaultCredentialItem>
  env_vars: Record<string, string>
}

const VAULT_CACHE_TTL_MS = 60_000
const vaultCache = new Map<string, { expiresAt: number; data: VaultResolveResponse }>()

export function clearVaultCredentialCache(): void {
  vaultCache.clear()
}

/**
 * Fetches decrypted platform credentials directly from AISaaS Console DB Credential Vault
 * (`POST /v1/control/credentials/resolve`) in memory (never writes secrets to local disk).
 * Returns null gracefully when Control Plane credentials are unavailable or offline.
 */
export async function resolveVaultCredentials(
  opts: {
    keys?: string[]
    env?: ConsoleTargetEnv
    consoleOpts?: ResolveConsoleConnectionOptions
    fetchImpl?: typeof fetch
    bypassCache?: boolean
  } = {},
): Promise<VaultResolveResponse | null> {
  const targetEnv: ConsoleTargetEnv = opts.env ?? 'production'
  const conn = resolveConsoleConnection({
    ...(opts.consoleOpts ?? {}),
    targetEnv,
    allowMissing: true,
    requireUrl: false,
    requireToken: false,
  })
  if (!conn?.baseUrl || !conn?.token) return null

  const normalizedKeys = (opts.keys ?? [])
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
    .sort()
  const tokenHashPrefix = createHash('sha256').update(conn.token).digest('hex').slice(0, 16)
  const envScope = conn.env ?? targetEnv
  const workspaceScope = conn.workspaceId ?? 'default'
  const cacheKey = `${conn.baseUrl}|${envScope}|${workspaceScope}|${tokenHashPrefix}|${normalizedKeys.join(',')}`
  if (!opts.bypassCache) {
    const hit = vaultCache.get(cacheKey)
    if (hit && hit.expiresAt > Date.now()) {
      return hit.data
    }
  }

  try {
    const res = await consoleFetchJson<VaultResolveResponse>(conn, '/v1/control/credentials/resolve', {
      method: 'POST',
      body: normalizedKeys.length > 0 ? { keys: normalizedKeys } : {},
      timeoutMs: 8_000,
      maxRetries: 1,
      fetchImpl: opts.fetchImpl,
    })
    if (res?.ok && res.credentials) {
      vaultCache.set(cacheKey, {
        expiresAt: Date.now() + VAULT_CACHE_TTL_MS,
        data: res,
      })
      return res
    }
    return null
  } catch {
    return null
  }
}

export async function resolveVaultEnvVars(
  keys?: string[],
  opts: {
    env?: ConsoleTargetEnv
    consoleOpts?: ResolveConsoleConnectionOptions
    fetchImpl?: typeof fetch
    bypassCache?: boolean
  } = {},
): Promise<Record<string, string>> {
  const res = await resolveVaultCredentials({
    keys,
    env: opts.env,
    consoleOpts: opts.consoleOpts,
    fetchImpl: opts.fetchImpl,
    bypassCache: opts.bypassCache,
  })
  return res?.env_vars ?? {}
}
