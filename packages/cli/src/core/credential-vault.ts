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
  payload: Record<string, unknown> & {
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

function toSafeEnvKeySegment(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
}

function parseJsonObjectPayload(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // not valid JSON object
  }
  return null
}

/**
 * Derives process env vars for a single resolved Vault credential item, combining
 * server-supplied `env_vars` with structured JSON `payload` fallback mapping
 * (e.g. `google_login_oauth_client` -> `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
 * `GOOGLE_LOGIN_OAUTH_CLIENT`).
 */
export function deriveVaultCredentialEnvVars(
  credKey: string,
  item?: {
    payload?: Record<string, unknown>
    env_vars?: Record<string, string>
  },
): Record<string, string> {
  const normalizedKey = credKey.trim().toLowerCase()
  const out: Record<string, string> = {}

  if (item?.env_vars && typeof item.env_vars === 'object') {
    for (const [k, v] of Object.entries(item.env_vars)) {
      if (typeof v === 'string' && v.length > 0) {
        out[k] = v
      }
    }
  }

  const rawPayload =
    item?.payload && typeof item.payload === 'object' && !Array.isArray(item.payload)
      ? item.payload
      : null
  if (!rawPayload) return out

  const parsedValueObj =
    typeof rawPayload.value === 'string' ? parseJsonObjectPayload(rawPayload.value) : null
  const fields: Record<string, unknown> = {
    ...(parsedValueObj ?? {}),
    ...rawPayload,
  }

  if (normalizedKey === 'google_login_oauth_client') {
    const clientId = typeof fields.client_id === 'string' ? fields.client_id.trim() : ''
    const clientSecret = typeof fields.client_secret === 'string' ? fields.client_secret.trim() : ''
    const redirectUri = typeof fields.redirect_uri === 'string' ? fields.redirect_uri.trim() : ''
    if (clientId && !out.GOOGLE_CLIENT_ID) out.GOOGLE_CLIENT_ID = clientId
    if (clientSecret && !out.GOOGLE_CLIENT_SECRET) out.GOOGLE_CLIENT_SECRET = clientSecret
    if (redirectUri && !out.GOOGLE_REDIRECT_URI) out.GOOGLE_REDIRECT_URI = redirectUri
    if (!out.GOOGLE_LOGIN_OAUTH_CLIENT && (clientId || clientSecret)) {
      out.GOOGLE_LOGIN_OAUTH_CLIENT =
        typeof rawPayload.value === 'string' && rawPayload.value.trim().length > 0
          ? rawPayload.value.trim()
          : JSON.stringify(rawPayload)
    }
    return out
  }

  if (Object.keys(out).length === 0) {
    const keyPrefix = toSafeEnvKeySegment(normalizedKey)
    if (!keyPrefix) return out

    if (typeof rawPayload.value === 'string' && rawPayload.value.trim().length > 0) {
      out[keyPrefix] = rawPayload.value
      if (parsedValueObj) {
        for (const [field, val] of Object.entries(parsedValueObj)) {
          if (typeof val !== 'string' || val.trim().length === 0) continue
          const fieldSeg = toSafeEnvKeySegment(field)
          if (fieldSeg) out[`${keyPrefix}_${fieldSeg}`] = val
        }
      }
      return out
    }

    let mappedFields = 0
    for (const [field, val] of Object.entries(rawPayload)) {
      if (typeof val !== 'string' || val.trim().length === 0) continue
      const fieldSeg = toSafeEnvKeySegment(field)
      if (!fieldSeg) continue
      out[`${keyPrefix}_${fieldSeg}`] = val
      mappedFields += 1
    }
    if (mappedFields > 0) {
      out[keyPrefix] = JSON.stringify(rawPayload)
    }
  }

  return out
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
      const mergedEnvVars: Record<string, string> = { ...(res.env_vars ?? {}) }
      for (const [credKey, item] of Object.entries(res.credentials)) {
        const derived = deriveVaultCredentialEnvVars(credKey, item)
        if (Object.keys(derived).length > 0) {
          item.env_vars = { ...derived, ...(item.env_vars ?? {}) }
          for (const [envKey, envVal] of Object.entries(derived)) {
            if (!(envKey in mergedEnvVars)) {
              mergedEnvVars[envKey] = envVal
            }
          }
        }
      }
      res.env_vars = mergedEnvVars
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

export const CREDENTIAL_EXPIRING_SOON_WINDOW_DAYS = 14

export interface ExpiringSoonCredential {
  cred_key: string
  label: string | null
  expires_at: string
  days_remaining: number
  expired: boolean
  status: string | null
}

/**
 * Normalize `--expires-at <YYYY-MM-DD|ISO>` into a canonical UTC ISO-8601 timestamp.
 * Returns `null` when the input is invalid.
 */
export function normalizeCredentialExpiresAt(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1])
    const month = Number(dateOnlyMatch[2])
    const day = Number(dateOnlyMatch[3])
    const parsed = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 0))
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) {
      return null
    }
    return parsed.toISOString()
  }
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

/**
 * Offline, zero-network filter returning Vault credentials whose `expires_at` is within
 * `windowDays` (default 14 days, inclusive) or already elapsed.
 */
export function extractExpiringSoonCredentials(
  credentials: unknown,
  opts?: { nowMs?: number; windowDays?: number },
): ExpiringSoonCredential[] {
  if (!Array.isArray(credentials)) return []
  const nowMs = opts?.nowMs ?? Date.now()
  const windowDays = opts?.windowDays ?? CREDENTIAL_EXPIRING_SOON_WINDOW_DAYS
  const thresholdMs = nowMs + windowDays * 86_400_000
  const out: ExpiringSoonCredential[] = []

  for (const item of credentials) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec.auto_renewable === true || rec.expiring_soon === false) continue
    const credKey = typeof rec.cred_key === 'string' ? rec.cred_key.trim() : ''
    const rawExpires = typeof rec.expires_at === 'string' ? rec.expires_at.trim() : ''
    if (!credKey || !rawExpires) continue
    const expiresMs = Date.parse(rawExpires)
    if (!Number.isFinite(expiresMs)) continue
    if (expiresMs <= thresholdMs) {
      const diffDays = (expiresMs - nowMs) / 86_400_000
      const daysRemaining = diffDays <= 0 ? Math.floor(diffDays) : Math.ceil(diffDays)
      out.push({
        cred_key: credKey,
        label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : null,
        expires_at: new Date(expiresMs).toISOString(),
        days_remaining: daysRemaining,
        expired: expiresMs <= nowMs,
        status: typeof rec.status === 'string' && rec.status.trim() ? rec.status.trim() : null,
      })
    }
  }

  return out.sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at))
}
