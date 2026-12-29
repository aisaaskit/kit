import { EXIT_CODES } from '@aisaaskit/contracts'
import { CLI_VERSION } from '../../core/constants.js'
import type {
  ConsoleTargetEnv,
  ResolveConsoleConnectionOptions,
} from '../../core/console-client.js'
import {
  resolveVaultCredentials,
  type VaultResolveResponse,
} from '../../core/credential-vault.js'
import { CliExecutionError } from '../../core/envelope.js'
import { normalizeDomainHost } from './seo-growth-ops.js'

export const DEFAULT_OPENSEO_MCP_TIMEOUT_MS = 30_000
const DEFAULT_OPENSEO_USER_AGENT = `aisaaskit-cli/${CLI_VERSION} (openseo-mcp)`

export interface OpenSeoMcpConfig {
  apiKey: string
  mcpUrl: string
  source: string
}

export interface OpenSeoMcpDeps {
  fetchImpl?: typeof fetch
  resolveVaultImpl?: (opts: {
    keys?: string[]
    env?: ConsoleTargetEnv
    consoleOpts?: ResolveConsoleConnectionOptions
    fetchImpl?: typeof fetch
  }) => Promise<VaultResolveResponse | null>
  envMap?: Record<string, string | undefined>
}

export interface ResolvedOpenSeoProject {
  id: string
  name: string | null
  domain: string | null
  locationCode?: number
  languageCode?: string
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null
}

function toFiniteNum(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val)
    if (Number.isFinite(n)) return n
  }
  return null
}

export function normalizeOpenSeoMcpUrl(rawUrl: string): string {
  const cleanUrl = rawUrl.trim().replace(/\/+$/, '')
  return cleanUrl.endsWith('/mcp') ? cleanUrl : `${cleanUrl}/mcp`
}

export function normalizeApexDomain(domain: string): string {
  return normalizeDomainHost(domain).replace(/^www\./, '')
}

export async function resolveOpenSeoMcpConfig(opts: {
  env: ConsoleTargetEnv
  consoleOpts?: ResolveConsoleConnectionOptions
  deps?: OpenSeoMcpDeps
  throwOnMissingBaseUrl?: boolean
}): Promise<OpenSeoMcpConfig | null> {
  const deps = opts.deps ?? {}
  const resolveVaultImpl = deps.resolveVaultImpl ?? resolveVaultCredentials
  const envMap = deps.envMap ?? process.env
  const fetchImpl = deps.fetchImpl ?? fetch
  const throwOnMissingBaseUrl = opts.throwOnMissingBaseUrl ?? true

  const vaultRes = await resolveVaultImpl({
    keys: ['openseo_api_key'],
    env: opts.env,
    consoleOpts: opts.consoleOpts,
    fetchImpl,
  }).catch(() => null)

  const cred = vaultRes?.credentials?.openseo_api_key
  const vaultKey = (
    cred?.payload?.value ||
    cred?.env_vars?.OPENSEO_API_KEY ||
    vaultRes?.env_vars?.OPENSEO_API_KEY ||
    ''
  ).trim()
  if (vaultKey) {
    const rawUrl = (
      cred?.payload?.base_url ||
      cred?.env_vars?.OPENSEO_MCP_URL ||
      cred?.env_vars?.OPENSEO_API_URL ||
      cred?.env_vars?.OPENSEO_BASE_URL ||
      vaultRes?.env_vars?.OPENSEO_MCP_URL ||
      vaultRes?.env_vars?.OPENSEO_API_URL ||
      vaultRes?.env_vars?.OPENSEO_BASE_URL ||
      envMap.OPENSEO_MCP_URL ||
      envMap.OPENSEO_API_URL ||
      envMap.OPENSEO_BASE_URL ||
      ''
    ).trim()
    if (!rawUrl) {
      if (!throwOnMissingBaseUrl) return null
      throw new CliExecutionError({
        code: 'MISSING_OPENSEO_BASE_URL',
        category: 'auth',
        reason:
          'openseo_api_key is configured, but no OpenSEO base URL (OPENSEO_BASE_URL / OPENSEO_API_URL / OPENSEO_MCP_URL or Vault base_url) is set.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        hint: 'Set `--base-url https://your-openseo-host.example` via `aisaaskit console cred set --key openseo_api_key --value <key> --base-url https://your-openseo-host.example --env production --json` or export OPENSEO_BASE_URL.',
      })
    }
    return {
      apiKey: vaultKey,
      mcpUrl: normalizeOpenSeoMcpUrl(rawUrl),
      source: cred?.source ?? 'database',
    }
  }

  const envKey = envMap.OPENSEO_API_KEY?.trim()
  if (envKey) {
    const rawUrl = (
      envMap.OPENSEO_MCP_URL ||
      envMap.OPENSEO_API_URL ||
      envMap.OPENSEO_BASE_URL ||
      ''
    ).trim()
    if (!rawUrl) {
      if (!throwOnMissingBaseUrl) return null
      throw new CliExecutionError({
        code: 'MISSING_OPENSEO_BASE_URL',
        category: 'auth',
        reason:
          'OPENSEO_API_KEY is set, but no OpenSEO base URL (OPENSEO_BASE_URL / OPENSEO_API_URL / OPENSEO_MCP_URL) is configured.',
        exitCode: EXIT_CODES.AWAITING_AUTH,
        hint: 'Export `OPENSEO_BASE_URL=https://your-openseo-host.example` or configure `--base-url` in Console Vault.',
      })
    }
    return {
      apiKey: envKey,
      mcpUrl: normalizeOpenSeoMcpUrl(rawUrl),
      source: 'env_fallback',
    }
  }

  return null
}

type OpenSeoMcpEnvelope = {
  error?: { message?: string; code?: number }
  result?: {
    isError?: boolean
    structuredContent?: Record<string, unknown>
    content?: Array<{ type?: string; text?: string }>
  }
}

/**
 * Parse JSON or Server-Sent Events (SSE) MCP tool response payload.
 * Filters out non-JSON-RPC SSE ping/keepalive/progress frames and selects the
 * latest JSON-RPC envelope containing `result` or `error`.
 */
export function parseOpenSeoMcpPayload(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim()
  let parsed: OpenSeoMcpEnvelope | undefined

  if (!trimmed.startsWith('{') && trimmed.includes('data:')) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.startsWith('{'))
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        const candidate = JSON.parse(dataLines[i]!) as Record<string, unknown>
        if (
          candidate &&
          typeof candidate === 'object' &&
          !Array.isArray(candidate) &&
          ('result' in candidate || 'error' in candidate)
        ) {
          parsed = candidate as OpenSeoMcpEnvelope
          break
        }
      } catch {
        // Ignore non-JSON or malformed SSE frames (e.g. keepalive ping) and keep scanning backwards
      }
    }
    if (!parsed && dataLines.length > 0) {
      for (let i = dataLines.length - 1; i >= 0; i--) {
        try {
          parsed = JSON.parse(dataLines[i]!) as OpenSeoMcpEnvelope
          break
        } catch {
          // continue
        }
      }
    }
  }

  const envelope: OpenSeoMcpEnvelope = parsed ?? (JSON.parse(trimmed) as OpenSeoMcpEnvelope)

  if (envelope.error) {
    throw new Error(envelope.error.message || `OpenSEO MCP error ${String(envelope.error.code ?? '')}`)
  }
  if (envelope.result?.isError) {
    const errText =
      envelope.result.content?.map((c) => c.text).filter(Boolean).join(' ') || 'OpenSEO tool error'
    throw new Error(errText)
  }
  if (envelope.result?.structuredContent && typeof envelope.result.structuredContent === 'object') {
    return envelope.result.structuredContent
  }
  const firstText = envelope.result?.content?.[0]?.text
  if (typeof firstText === 'string' && firstText.trim().startsWith('{')) {
    return JSON.parse(firstText) as Record<string, unknown>
  }
  return {}
}

export async function callOpenSeoMcpTool(
  cfg: OpenSeoMcpConfig,
  toolName: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  opts?: { timeoutMs?: number; userAgent?: string },
): Promise<Record<string, unknown>> {
  const res = await fetchImpl(cfg.mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${cfg.apiKey}`,
      'x-api-key': cfg.apiKey,
      'User-Agent': opts?.userAgent ?? DEFAULT_OPENSEO_USER_AGENT,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
    signal: AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_OPENSEO_MCP_TIMEOUT_MS),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`OpenSEO MCP HTTP ${res.status}: ${text.slice(0, 180)}`)
  }
  return parseOpenSeoMcpPayload(text)
}

/**
 * Strictly resolve an OpenSEO project matching `domain`:
 * - Exact apex domain match (`projDomain === normalizedTarget`)
 * - Or a single untagged project (`!projDomain && projects.length === 1`)
 * Never falls back to a project whose domain belongs to a different site.
 */
export async function resolveOpenSeoProjectByDomain(
  cfg: OpenSeoMcpConfig,
  domain: string,
  fetchImpl: typeof fetch = fetch,
  opts?: { timeoutMs?: number; userAgent?: string },
): Promise<ResolvedOpenSeoProject | null> {
  const payload = await callOpenSeoMcpTool(cfg, 'list_projects', { domain }, fetchImpl, opts)
  const projects = Array.isArray(payload.projects)
    ? payload.projects
    : Array.isArray(asObj(payload.data)?.projects)
      ? (asObj(payload.data)?.projects as unknown[])
      : []

  const normalizedTarget = normalizeApexDomain(domain)
  for (const item of projects) {
    const rec = asObj(item)
    if (!rec || typeof rec.id !== 'string') continue
    const projDomain =
      typeof rec.domain === 'string' && rec.domain.trim()
        ? normalizeApexDomain(rec.domain)
        : ''
    if (projDomain === normalizedTarget || (!projDomain && projects.length === 1)) {
      return {
        id: rec.id,
        name: typeof rec.name === 'string' ? rec.name : null,
        domain: typeof rec.domain === 'string' ? rec.domain : null,
        locationCode: toFiniteNum(rec.locationCode) ?? undefined,
        languageCode: typeof rec.languageCode === 'string' ? rec.languageCode : undefined,
      }
    }
  }
  return null
}

export function extractRankTrackers(payload: Record<string, unknown>): unknown[] {
  const data = asObj(payload.data)
  const candidates = [payload.configs, payload.trackers, data?.configs, data?.trackers]
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) return candidate
  }
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate
  }
  return []
}

/**
 * Filter rank trackers to active (`isActive !== false`) trackers matching `domain`
 * (or trackers with no explicit domain field). Never returns inactive or foreign-domain trackers.
 */
export function filterActiveDomainRankTrackers(
  payload: Record<string, unknown>,
  domain: string,
): Array<Record<string, unknown>> {
  const normalizedTarget = normalizeApexDomain(domain)
  return extractRankTrackers(payload)
    .map((item) => asObj(item))
    .filter((rec): rec is Record<string, unknown> => {
      if (!rec || rec.isActive === false) return false
      const tDomain =
        typeof rec.domain === 'string' && rec.domain.trim()
          ? normalizeApexDomain(rec.domain)
          : ''
      return tDomain === '' || tDomain === normalizedTarget
    })
}

/**
 * Paginate through `get_rank_tracker` rows to collect every tracked keyword for a tracker.
 */
export async function fetchAllTrackedKeywords(
  cfg: OpenSeoMcpConfig,
  projectId: string,
  trackerId: string,
  fetchImpl: typeof fetch = fetch,
  opts?: { pageSize?: number; maxPages?: number; timeoutMs?: number; userAgent?: string },
): Promise<string[]> {
  const pageSize = Math.max(1, Math.min(1000, opts?.pageSize ?? 500))
  const maxPages = Math.max(1, Math.min(50, opts?.maxPages ?? 20))
  const keywords: string[] = []
  const seen = new Set<string>()

  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize
    const res = await callOpenSeoMcpTool(
      cfg,
      'get_rank_tracker',
      { projectId, trackerId, offset, limit: pageSize },
      fetchImpl,
      opts,
    )
    const resultsObj = asObj(res.results) ?? asObj(res.data)
    const rows = Array.isArray(resultsObj?.rows)
      ? (resultsObj.rows as unknown[])
      : Array.isArray(res.rows)
        ? (res.rows as unknown[])
        : []

    let addedOnPage = 0
    for (const row of rows) {
      const kw = asObj(row)?.keyword
      if (typeof kw === 'string' && kw.trim()) {
        const key = kw.trim().toLowerCase()
        if (!seen.has(key)) {
          seen.add(key)
          keywords.push(kw.trim())
          addedOnPage++
        }
      }
    }

    const total = toFiniteNum(resultsObj?.total ?? res.total)
    const hasMore = resultsObj?.hasMore === true || res.hasMore === true
    if (rows.length === 0) break
    if (rows.length < pageSize && !hasMore) break
    if (total !== null && offset + rows.length >= total) break
    if (addedOnPage === 0) break
  }

  return keywords
}
