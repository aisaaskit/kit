import { createPrivateKey, createPublicKey, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  controlApiPath,
  EXIT_CODES,
  type CommandSpec,
} from '@aisaaskit/contracts'
import { getBooleanFlag, getStringFlag } from '../../core/argv.js'
import {
  consoleFetchJson,
  resolveConsoleConnection,
  type ConsoleTargetEnv,
} from '../../core/console-client.js'
import { CLI_VERSION } from '../../core/constants.js'
import { CliExecutionError, okResult } from '../../core/envelope.js'
import type { CommandContext } from '../../core/registry.js'
type FetchLike = typeof fetch
import type { PromoteAppContext } from './types.js'

export const OFFICIAL_MCP_REGISTRY_URL = 'https://registry.modelcontextprotocol.io'
export const MCP_REGISTRY_SERVER_SCHEMA_2025_12_11 =
  'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json'
export const MCP_REGISTRY_DESCRIPTION_MAX_CHARS = 100
export const DEFAULT_MCP_REGISTRY_CREDENTIAL_KEY = 'mcp_registry_ed25519_private_key'

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const REVERSE_DNS_SLUG_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\/[a-z0-9][a-z0-9._-]{0,63}$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const MCP_REGISTRY_AUTH_HEADER_RE = /^v=MCPv1;\s*k=ed25519;\s*p=([A-Za-z0-9+/=]+)$/

export interface McpRegistryRemote {
  type: 'streamable-http' | 'sse'
  url: string
}

export interface McpRegistryRepository {
  url: string
  source: 'github' | 'gitlab' | 'bitbucket' | 'other'
  id?: string
  subfolder?: string
}

export interface McpRegistryServerJson {
  $schema: string
  name: string
  description: string
  version: string
  title?: string
  websiteUrl?: string
  repository?: McpRegistryRepository
  remotes?: McpRegistryRemote[]
  packages?: Array<Record<string, unknown>>
}

export interface McpRegistryValidationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
}

export interface McpRegistryAuthEndpointCheck {
  url: string
  ok: boolean
  status: number | null
  public_key_base64: string | null
  key_matches_private_key?: boolean
  error: string | null
}

export interface McpRegistryLiveEntry {
  name: string
  version: string
  status: string | null
  is_latest: boolean
  published_at: string | null
  updated_at: string | null
}

export interface PromoteMcpRegistryResult {
  app_id: string
  env: ConsoleTargetEnv
  dry_run: boolean
  registry_url: string
  domain: string
  server_json_path: string | null
  wrote_server_json: boolean
  server_json: McpRegistryServerJson
  validation: McpRegistryValidationResult
  auth_endpoint: McpRegistryAuthEndpointCheck
  ready_to_publish: boolean
  published: boolean
  verified: boolean
  live_entry: McpRegistryLiveEntry | null
}

export function normalizeDomainFromUrl(urlOrDomain: string): string {
  const trimmed = urlOrDomain.trim()
  if (!trimmed) return ''
  try {
    const parsed = /^https?:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : new URL(`https://${trimmed}`)
    return parsed.hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return trimmed
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '')
      .replace(/^www\./, '')
  }
}

export function domainToReverseDns(domainOrUrl: string): string {
  const host = normalizeDomainFromUrl(domainOrUrl)
  if (!host) return ''
  return host.split('.').filter(Boolean).reverse().join('.')
}

export function trimMcpRegistryDescription(
  raw: string,
  maxChars = MCP_REGISTRY_DESCRIPTION_MAX_CHARS,
): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  const budget = Math.max(1, maxChars - 3)
  const slice = collapsed.slice(0, budget)
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace >= Math.floor(budget * 0.6) ? slice.slice(0, lastSpace) : slice
  return `${cut.replace(/[\s,.;:!?-]+$/, '')}...`
}

function inferRepositorySource(url: string): McpRegistryRepository['source'] {
  const lower = url.toLowerCase()
  if (lower.includes('github.com')) return 'github'
  if (lower.includes('gitlab.com')) return 'gitlab'
  if (lower.includes('bitbucket.org')) return 'bitbucket'
  return 'other'
}

function normalizeRepositoryUrl(raw: unknown): McpRegistryRepository | undefined {
  if (!raw) return undefined
  if (typeof raw === 'string') {
    const cleaned = raw
      .trim()
      .replace(/^git\+/, '')
      .replace(/\.git$/, '')
    if (!/^https?:\/\//i.test(cleaned)) return undefined
    return { url: cleaned, source: inferRepositorySource(cleaned) }
  }
  if (typeof raw === 'object' && raw !== null) {
    const obj = raw as Record<string, unknown>
    if (typeof obj.url === 'string' && obj.url.trim()) {
      const cleaned = obj.url
        .trim()
        .replace(/^git\+/, '')
        .replace(/\.git$/, '')
      if (!/^https?:\/\//i.test(cleaned)) return undefined
      const source =
        typeof obj.source === 'string' &&
        ['github', 'gitlab', 'bitbucket', 'other'].includes(obj.source)
          ? (obj.source as McpRegistryRepository['source'])
          : inferRepositorySource(cleaned)
      return {
        url: cleaned,
        source,
        ...(typeof obj.id === 'string' && obj.id.trim() ? { id: obj.id.trim() } : {}),
        ...(typeof obj.subfolder === 'string' && obj.subfolder.trim()
          ? { subfolder: obj.subfolder.trim() }
          : {}),
      }
    }
  }
  return undefined
}

function sanitizeSlugSegment(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
  return slug.slice(0, 64) || 'mcp'
}

function readJsonFileSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export interface BuildMcpRegistryServerJsonInput {
  app: PromoteAppContext
  projectDir?: string
  existingServerJson?: Record<string, unknown> | null
  serverCard?: Record<string, unknown> | null
  explicitName?: string
  explicitTitle?: string
  explicitDescription?: string
  explicitVersion?: string
  explicitMcpUrl?: string
  explicitWebsiteUrl?: string
  explicitRepositoryUrl?: string
}

export function buildMcpRegistryServerJson(
  input: BuildMcpRegistryServerJsonInput,
): McpRegistryServerJson {
  const pkg = input.projectDir ? readJsonFileSafe(resolve(input.projectDir, 'package.json')) : null
  const existing = input.existingServerJson ?? null
  const card = input.serverCard ?? null

  const websiteUrl = (
    input.explicitWebsiteUrl ??
    (typeof existing?.websiteUrl === 'string' ? existing.websiteUrl : undefined) ??
    (typeof card?.websiteUrl === 'string' ? card.websiteUrl : undefined) ??
    input.app.base_url
  )
    .trim()
    .replace(/\/+$/, '')

  const domain = normalizeDomainFromUrl(websiteUrl || input.app.domain || '')
  const reverseDns = domainToReverseDns(domain)

  let name = (
    input.explicitName ??
    (typeof existing?.name === 'string' && existing.name.includes('/') ? existing.name : undefined)
  )?.trim()

  if (!name) {
    const rawSlugSource =
      (typeof card?.name === 'string' && card.name.trim()) ||
      (typeof existing?.name === 'string' && existing.name.trim()) ||
      input.app.app_id ||
      'mcp'
    const slug = sanitizeSlugSegment(
      rawSlugSource.includes('/') ? rawSlugSource.split('/').pop() || 'mcp' : rawSlugSource,
    )
    name = reverseDns ? `${reverseDns}/${slug}` : slug
  }

  const version = (
    input.explicitVersion ??
    (typeof existing?.version === 'string' ? existing.version : undefined) ??
    (typeof card?.version === 'string' ? card.version : undefined) ??
    (typeof pkg?.version === 'string' ? pkg.version : undefined) ??
    '0.1.0'
  ).trim()

  const title = (
    input.explicitTitle ??
    (typeof existing?.title === 'string' ? existing.title : undefined) ??
    (typeof card?.title === 'string' ? card.title : undefined) ??
    `${input.app.name} MCP Server`
  ).trim()

  let description: string
  if (input.explicitDescription !== undefined) {
    description = input.explicitDescription.trim()
  } else if (typeof existing?.description === 'string' && existing.description.trim()) {
    description = existing.description.trim()
  } else {
    const fallbackRaw =
      (typeof card?.description === 'string' && card.description.trim()) ||
      (typeof pkg?.description === 'string' && pkg.description.trim()) ||
      input.app.tagline ||
      input.app.summary ||
      `Hosted Streamable HTTP MCP server for ${input.app.name}.`
    description = trimMcpRegistryDescription(fallbackRaw, MCP_REGISTRY_DESCRIPTION_MAX_CHARS)
  }

  const cardTransport =
    card?.transport && typeof card.transport === 'object'
      ? (card.transport as Record<string, unknown>)
      : null
  const existingRemotes = Array.isArray(existing?.remotes)
    ? (existing.remotes as Array<Record<string, unknown>>)
    : []
  const cardRemotes = Array.isArray(card?.remotes)
    ? (card.remotes as Array<Record<string, unknown>>)
    : []

  let mcpUrl = (
    input.explicitMcpUrl ??
    (typeof existingRemotes[0]?.url === 'string' ? existingRemotes[0].url : undefined) ??
    (typeof cardRemotes[0]?.url === 'string' ? cardRemotes[0].url : undefined) ??
    (typeof cardTransport?.endpoint === 'string' ? cardTransport.endpoint : undefined) ??
    (websiteUrl ? `${websiteUrl}/mcp` : '')
  ).trim()
  if (mcpUrl && mcpUrl.startsWith('/') && websiteUrl) {
    mcpUrl = `${websiteUrl}${mcpUrl}`
  }

  const repository =
    normalizeRepositoryUrl(input.explicitRepositoryUrl) ??
    normalizeRepositoryUrl(existing?.repository) ??
    normalizeRepositoryUrl(card?.repository) ??
    normalizeRepositoryUrl(pkg?.repository)

  const remotes: McpRegistryRemote[] = mcpUrl
    ? [{ type: 'streamable-http', url: mcpUrl }]
    : []

  const packages = Array.isArray(existing?.packages)
    ? (existing.packages as Array<Record<string, unknown>>)
    : undefined

  return {
    $schema: MCP_REGISTRY_SERVER_SCHEMA_2025_12_11,
    name,
    description,
    ...(title ? { title } : {}),
    ...(repository ? { repository } : {}),
    version,
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(remotes.length > 0 ? { remotes } : {}),
    ...(packages && packages.length > 0 ? { packages } : {}),
  }
}

export function validateMcpRegistryServerJson(
  manifest: McpRegistryServerJson,
  expectedDomain?: string,
): McpRegistryValidationResult {
  const errors: string[] = []
  const warnings: string[] = []

  if (manifest.$schema !== MCP_REGISTRY_SERVER_SCHEMA_2025_12_11) {
    errors.push(
      `$schema must be "${MCP_REGISTRY_SERVER_SCHEMA_2025_12_11}" (got "${manifest.$schema || ''}").`,
    )
  }

  const name = typeof manifest.name === 'string' ? manifest.name.trim() : ''
  if (!name || !REVERSE_DNS_SLUG_RE.test(name)) {
    errors.push(
      `name "${name}" must be a valid reverse-DNS slug (e.g. "app.aisaaskit/docs", lowercase reverse domain + "/" + slug).`,
    )
  } else if (expectedDomain) {
    const expectedReverseDns = domainToReverseDns(expectedDomain)
    if (expectedReverseDns && !name.startsWith(`${expectedReverseDns}/`)) {
      errors.push(
        `name "${name}" does not match reverse-DNS namespace "${expectedReverseDns}/*" for domain "${normalizeDomainFromUrl(expectedDomain)}".`,
      )
    }
  }

  const description = typeof manifest.description === 'string' ? manifest.description.trim() : ''
  if (!description) {
    errors.push('description is required and must be non-empty.')
  } else if (description.length > MCP_REGISTRY_DESCRIPTION_MAX_CHARS) {
    errors.push(
      `description exceeds ${MCP_REGISTRY_DESCRIPTION_MAX_CHARS} characters (got ${description.length} chars).`,
    )
  }

  const version = typeof manifest.version === 'string' ? manifest.version.trim() : ''
  if (!version || !SEMVER_RE.test(version)) {
    errors.push(`version "${version}" must be a valid semver string (e.g. "0.3.33").`)
  }

  if (manifest.websiteUrl !== undefined) {
    try {
      const parsed = new URL(manifest.websiteUrl)
      if (parsed.protocol !== 'https:') {
        errors.push(`websiteUrl "${manifest.websiteUrl}" must use https://.`)
      }
    } catch {
      errors.push(`websiteUrl "${manifest.websiteUrl}" is not a valid URL.`)
    }
  }

  const remotes = Array.isArray(manifest.remotes) ? manifest.remotes : []
  const packages = Array.isArray(manifest.packages) ? manifest.packages : []
  if (remotes.length === 0 && packages.length === 0) {
    errors.push('server.json must define at least one entry in `remotes` or `packages`.')
  }
  for (const [idx, remote] of remotes.entries()) {
    if (!remote || (remote.type !== 'streamable-http' && remote.type !== 'sse')) {
      errors.push(`remotes[${idx}].type must be "streamable-http" or "sse".`)
    }
    try {
      const parsed = new URL(remote.url)
      if (parsed.protocol !== 'https:') {
        errors.push(`remotes[${idx}].url "${remote.url}" must use https://.`)
      }
    } catch {
      errors.push(`remotes[${idx}].url "${remote?.url ?? ''}" is not a valid URL.`)
    }
  }

  if (!manifest.repository) {
    warnings.push('Optional `repository` metadata is omitted; adding a GitHub URL improves registry trust.')
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  }
}

/**
 * Parse an Ed25519 private key from PEM, 32-byte hex seed (64 hex chars),
 * 64-byte hex keypair (128 hex chars), or base64 (raw 32-byte / 64-byte / PKCS8 DER).
 */
export function parseEd25519PrivateKey(rawKey: string): KeyObject {
  const trimmed = rawKey.trim()
  if (!trimmed) {
    throw new Error('Ed25519 private key is empty')
  }

  const unescaped = trimmed.includes('\\n')
    ? trimmed.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n')
    : trimmed

  if (
    unescaped.includes('BEGIN PRIVATE KEY') ||
    unescaped.includes('BEGIN ENCRYPTED PRIVATE KEY')
  ) {
    const keyObj = createPrivateKey(unescaped)
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      throw new Error(`Expected ed25519 private key, got ${keyObj.asymmetricKeyType ?? 'unknown'}`)
    }
    return keyObj
  }

  const compact = unescaped.replace(/\s+/g, '')
  const normalizedHex = compact.replace(/^0x/i, '')
  if (/^[0-9a-fA-F]{64}$/.test(normalizedHex)) {
    const seed = Buffer.from(normalizedHex, 'hex')
    return createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
      format: 'der',
      type: 'pkcs8',
    })
  }
  if (/^[0-9a-fA-F]{128}$/.test(normalizedHex)) {
    const seed = Buffer.from(normalizedHex.slice(0, 64), 'hex')
    return createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
      format: 'der',
      type: 'pkcs8',
    })
  }

  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) {
    const stdB64 = compact.replace(/-/g, '+').replace(/_/g, '/')
    const paddedB64 = stdB64.padEnd(Math.ceil(stdB64.length / 4) * 4, '=')
    const decoded = Buffer.from(paddedB64, 'base64')
    if (decoded.length === 32) {
      return createPrivateKey({
        key: Buffer.concat([ED25519_PKCS8_PREFIX, decoded]),
        format: 'der',
        type: 'pkcs8',
      })
    }
    if (decoded.length === 64) {
      return createPrivateKey({
        key: Buffer.concat([ED25519_PKCS8_PREFIX, decoded.subarray(0, 32)]),
        format: 'der',
        type: 'pkcs8',
      })
    }
    const keyObj = createPrivateKey({ key: decoded, format: 'der', type: 'pkcs8' })
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      throw new Error(`Expected ed25519 private key, got ${keyObj.asymmetricKeyType ?? 'unknown'}`)
    }
    return keyObj
  }

  throw new Error(
    'Unsupported Ed25519 private key format (expected PEM, 64/128-char hex, or base64 raw/PKCS8 key)',
  )
}

export function deriveEd25519PublicKeyBase64(privateKey: KeyObject): string {
  const pub = createPublicKey(privateKey)
  const spki = pub.export({ format: 'der', type: 'spki' }) as Buffer
  if (
    spki.length === ED25519_SPKI_PREFIX.length + 32 &&
    spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
  ) {
    return spki.subarray(ED25519_SPKI_PREFIX.length).toString('base64')
  }
  throw new Error('Failed to extract 32-byte raw Ed25519 public key from private key')
}

export function signMcpRegistryTimestamp(timestamp: string, privateKey: KeyObject): string {
  return cryptoSign(null, Buffer.from(timestamp, 'utf8'), privateKey).toString('hex')
}

export async function checkMcpRegistryAuthEndpoint(
  origin: string,
  fetchImpl: FetchLike = fetch,
): Promise<McpRegistryAuthEndpointCheck> {
  const cleanOrigin = origin.trim().replace(/\/+$/, '')
  const url = `${cleanOrigin}/.well-known/mcp-registry-auth`
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'text/plain, */*',
        'User-Agent': `aisaaskit-cli/${CLI_VERSION} (promote-mcp-registry)`,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    })
    const body = (await res.text()).trim()
    if (res.status !== 200) {
      return {
        url,
        ok: false,
        status: res.status,
        public_key_base64: null,
        error: `Expected HTTP 200 from ${url}, got HTTP ${res.status}.`,
      }
    }
    const match = body.match(MCP_REGISTRY_AUTH_HEADER_RE)
    if (!match) {
      return {
        url,
        ok: false,
        status: res.status,
        public_key_base64: null,
        error: `Invalid /.well-known/mcp-registry-auth payload format (expected "v=MCPv1; k=ed25519; p=<base64>").`,
      }
    }
    const pubBase64 = match[1]
    const rawPubBytes = Buffer.from(pubBase64, 'base64')
    if (rawPubBytes.length !== 32) {
      return {
        url,
        ok: false,
        status: res.status,
        public_key_base64: pubBase64,
        error: `Ed25519 public key in ${url} decoded to ${rawPubBytes.length} bytes (expected 32 bytes).`,
      }
    }
    return {
      url,
      ok: true,
      status: res.status,
      public_key_base64: pubBase64,
      error: null,
    }
  } catch (err) {
    return {
      url,
      ok: false,
      status: null,
      public_key_base64: null,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function fetchServerCardOptional(
  origin: string,
  fetchImpl: FetchLike = fetch,
): Promise<Record<string, unknown> | null> {
  const cleanOrigin = origin.trim().replace(/\/+$/, '')
  if (!cleanOrigin) return null
  try {
    const res = await fetchImpl(`${cleanOrigin}/.well-known/mcp/server-card.json`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': `aisaaskit-cli/${CLI_VERSION} (promote-mcp-registry)`,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return null
    const data = (await res.json()) as unknown
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export async function resolveMcpRegistryPrivateKey(
  ctx: CommandContext,
  env: ConsoleTargetEnv,
  credentialKey = DEFAULT_MCP_REGISTRY_CREDENTIAL_KEY,
): Promise<string> {
  try {
    const conn = resolveConsoleConnection({
      flags: ctx.flags,
      cwd: ctx.cwd,
      targetEnv: env,
      allowMissing: true,
    })
    if (conn.baseUrl && conn.token) {
      const vault = await consoleFetchJson<{
        credentials?: Record<
          string,
          {
            env_vars?: Record<string, string>
            payload?: { value?: string; private_key?: string; key?: string }
          }
        >
        env_vars?: Record<string, string>
      }>(conn, controlApiPath('/credentials/resolve'), {
        method: 'POST',
        body: { keys: [credentialKey] },
        headers: { 'User-Agent': `aisaaskit-cli/${CLI_VERSION} (promote-mcp-registry)` },
        timeoutMs: 10_000,
      })

      const entry = vault?.credentials?.[credentialKey]
      const firstEnvVal = entry?.env_vars
        ? Object.values(entry.env_vars).find((v) => typeof v === 'string' && v.trim().length > 0)
        : undefined
      const key = (
        entry?.env_vars?.MCP_REGISTRY_ED25519_PRIVATE_KEY ??
        firstEnvVal ??
        entry?.payload?.private_key ??
        entry?.payload?.value ??
        entry?.payload?.key ??
        vault?.env_vars?.MCP_REGISTRY_ED25519_PRIVATE_KEY ??
        ''
      ).trim()
      if (key) return key
    }
  } catch {
    // Fall back to process.env if Console Vault is unreachable
  }

  const envKey = (process.env.MCP_REGISTRY_ED25519_PRIVATE_KEY ?? '').trim()
  if (envKey) return envKey

  throw new CliExecutionError({
    code: 'MCP_REGISTRY_PRIVATE_KEY_MISSING',
    category: 'authorization',
    reason: `Missing Ed25519 private key (not found in Console Vault "${credentialKey}" or MCP_REGISTRY_ED25519_PRIVATE_KEY env var).`,
    exitCode: EXIT_CODES.AWAITING_AUTH,
    hint: `Store the Ed25519 private key in Console Vault as "${credentialKey}" or set MCP_REGISTRY_ED25519_PRIVATE_KEY.`,
  })
}

export async function authenticateMcpRegistryHttp(input: {
  registryUrl: string
  domain: string
  privateKey: KeyObject
  now?: Date
  fetchImpl?: FetchLike
}): Promise<{ registry_token: string; expires_at?: number }> {
  const fetchImpl = input.fetchImpl ?? fetch
  const baseUrl = input.registryUrl.replace(/\/+$/, '')
  const timestamp = (input.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const signedTimestamp = signMcpRegistryTimestamp(timestamp, input.privateKey)

  const res = await fetchImpl(`${baseUrl}/v0.1/auth/http`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': `aisaaskit-cli/${CLI_VERSION} (promote-mcp-registry)`,
    },
    body: JSON.stringify({
      domain: input.domain,
      timestamp,
      signed_timestamp: signedTimestamp,
    }),
    signal: AbortSignal.timeout(15_000),
  })

  const rawText = await res.text()
  let parsed: Record<string, unknown> = {}
  try {
    parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {}
  } catch {
    parsed = {}
  }

  if (!res.ok) {
    const detail =
      (typeof parsed.detail === 'string' && parsed.detail) ||
      (typeof parsed.error === 'string' && parsed.error) ||
      (typeof parsed.message === 'string' && parsed.message) ||
      rawText.slice(0, 240)
    throw new CliExecutionError({
      code: 'MCP_REGISTRY_AUTH_FAILED',
      category: 'remote',
      reason: `Official MCP Registry Ed25519 HTTP auth failed (HTTP ${res.status}): ${detail || 'unauthorized'}.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      hint: `Verify https://${input.domain}/.well-known/mcp-registry-auth serves the matching Ed25519 public key.`,
    })
  }

  const token = (
    (typeof parsed.registry_token === 'string' ? parsed.registry_token : '') ||
    (typeof parsed.token === 'string' ? parsed.token : '')
  ).trim()
  if (!token) {
    throw new CliExecutionError({
      code: 'MCP_REGISTRY_AUTH_FAILED',
      category: 'remote',
      reason: 'Official MCP Registry /v0.1/auth/http succeeded but returned no registry_token.',
      exitCode: EXIT_CODES.EXECUTION_FAILED,
    })
  }

  return {
    registry_token: token,
    ...(typeof parsed.expires_at === 'number' ? { expires_at: parsed.expires_at } : {}),
  }
}

export async function publishToMcpRegistry(input: {
  registryUrl: string
  registryToken: string
  manifest: McpRegistryServerJson
  fetchImpl?: FetchLike
}): Promise<Record<string, unknown>> {
  const fetchImpl = input.fetchImpl ?? fetch
  const baseUrl = input.registryUrl.replace(/\/+$/, '')

  const res = await fetchImpl(`${baseUrl}/v0.1/publish`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.registryToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': `aisaaskit-cli/${CLI_VERSION} (promote-mcp-registry)`,
    },
    body: JSON.stringify(input.manifest),
    signal: AbortSignal.timeout(15_000),
  })

  const rawText = await res.text()
  let parsed: Record<string, unknown> = {}
  try {
    parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {}
  } catch {
    parsed = {}
  }

  if (!res.ok) {
    const detail =
      (typeof parsed.detail === 'string' && parsed.detail) ||
      (typeof parsed.error === 'string' && parsed.error) ||
      (typeof parsed.message === 'string' && parsed.message) ||
      rawText.slice(0, 300)
    throw new CliExecutionError({
      code: 'MCP_REGISTRY_PUBLISH_FAILED',
      category: 'remote',
      reason: `Official MCP Registry publish failed (HTTP ${res.status}): ${detail || 'rejected'}.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      hint: 'Check server.json version (bump if already published) and 2025-12-11 schema fields.',
    })
  }

  return parsed
}

export async function verifyMcpRegistryLiveEntry(input: {
  registryUrl: string
  name: string
  version: string
  retries?: number
  retryDelayMs?: number
  fetchImpl?: FetchLike
}): Promise<McpRegistryLiveEntry | null> {
  const fetchImpl = input.fetchImpl ?? fetch
  const baseUrl = input.registryUrl.replace(/\/+$/, '')
  const maxAttempts = Math.max(1, (input.retries ?? 2) + 1)
  const retryDelayMs = Math.max(0, input.retryDelayMs ?? 1500)

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(
        `${baseUrl}/v0.1/servers?search=${encodeURIComponent(input.name)}`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'User-Agent': `aisaaskit-cli/${CLI_VERSION} (promote-mcp-registry)`,
          },
          signal: AbortSignal.timeout(15_000),
        },
      )
      if (res.ok) {
        const data = (await res.json()) as {
          servers?: Array<{
            server?: { name?: string; version?: string }
            _meta?: Record<
              string,
              {
                status?: string
                isLatest?: boolean
                publishedAt?: string
                updatedAt?: string
              }
            >
          }>
        }
        const match = (data.servers ?? []).find(
          (item) =>
            item.server?.name === input.name && item.server?.version === input.version,
        )
        if (match?.server) {
          const officialMeta = match._meta?.['io.modelcontextprotocol.registry/official']
          return {
            name: match.server.name ?? input.name,
            version: match.server.version ?? input.version,
            status: officialMeta?.status ?? null,
            is_latest: Boolean(officialMeta?.isLatest),
            published_at: officialMeta?.publishedAt ?? null,
            updated_at: officialMeta?.updatedAt ?? null,
          }
        }
      }
    } catch {
      // Retry below
    }

    if (attempt < maxAttempts && retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs))
    }
  }

  return null
}

export interface RunPromoteMcpRegistryOptions {
  app: PromoteAppContext
  projectDir?: string
  env: ConsoleTargetEnv
  dryRun: boolean
  registryUrl?: string
  credentialKey?: string
  serverJsonPath?: string
  writeServerJson?: boolean
  explicitName?: string
  explicitTitle?: string
  explicitDescription?: string
  explicitVersion?: string
  explicitMcpUrl?: string
  explicitWebsiteUrl?: string
  explicitRepositoryUrl?: string
  resolvePrivateKey: () => Promise<string>
  fetchImpl?: FetchLike
  verifyRetryDelayMs?: number
}

export async function runPromoteMcpRegistry(
  options: RunPromoteMcpRegistryOptions,
): Promise<PromoteMcpRegistryResult> {
  const fetchImpl = options.fetchImpl ?? fetch
  const registryUrl = (options.registryUrl?.trim() || OFFICIAL_MCP_REGISTRY_URL).replace(/\/+$/, '')

  const defaultServerJsonPath = options.projectDir
    ? resolve(options.projectDir, 'server.json')
    : null
  const serverJsonPath = options.serverJsonPath
    ? resolve(options.projectDir ?? process.cwd(), options.serverJsonPath)
    : defaultServerJsonPath
  const existingServerJson = serverJsonPath ? readJsonFileSafe(serverJsonPath) : null

  const websiteOrigin = (
    options.explicitWebsiteUrl ??
    (typeof existingServerJson?.websiteUrl === 'string'
      ? existingServerJson.websiteUrl
      : undefined) ??
    options.app.base_url
  )
    .trim()
    .replace(/\/+$/, '')

  const domain = normalizeDomainFromUrl(websiteOrigin || options.app.domain || '')
  if (!domain) {
    throw new CliExecutionError({
      code: 'MCP_REGISTRY_MISSING_DOMAIN',
      category: 'args',
      reason: 'Unable to determine public HTTPS domain for MCP Registry verification.',
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Pass `--site-url https://<domain>` or link a project with a configured domain.',
    })
  }

  let canonicalOrigin = `https://${domain}`
  if (/^https?:\/\//i.test(websiteOrigin)) {
    try {
      const parsed = new URL(websiteOrigin)
      const portSuffix = parsed.port ? `:${parsed.port}` : ''
      canonicalOrigin = `${parsed.protocol}//${domain}${portSuffix}`
    } catch {
      canonicalOrigin = `https://${domain}`
    }
  }

  const [serverCard, authEndpoint] = await Promise.all([
    fetchServerCardOptional(canonicalOrigin, fetchImpl),
    checkMcpRegistryAuthEndpoint(canonicalOrigin, fetchImpl),
  ])

  const manifest = buildMcpRegistryServerJson({
    app: options.app,
    projectDir: options.projectDir,
    existingServerJson,
    serverCard,
    explicitName: options.explicitName,
    explicitTitle: options.explicitTitle,
    explicitDescription: options.explicitDescription,
    explicitVersion: options.explicitVersion,
    explicitMcpUrl: options.explicitMcpUrl,
    explicitWebsiteUrl: canonicalOrigin,
    explicitRepositoryUrl: options.explicitRepositoryUrl,
  })

  const validation = validateMcpRegistryServerJson(manifest, domain)
  if (!validation.valid) {
    throw new CliExecutionError({
      code: 'MCP_REGISTRY_INVALID_MANIFEST',
      category: 'validation',
      reason: `Invalid 2025-12-11 server.json: ${validation.errors.join(' ')}`,
      exitCode: EXIT_CODES.INVALID_ARGS,
      hint: 'Fix the server.json fields (reverse-DNS name, <=100 char description, semver version, HTTPS streamable-http remote) and re-run.',
    })
  }

  if (options.dryRun) {
    return {
      app_id: options.app.app_id,
      env: options.env,
      dry_run: true,
      registry_url: registryUrl,
      domain,
      server_json_path: serverJsonPath,
      wrote_server_json: false,
      server_json: manifest,
      validation,
      auth_endpoint: authEndpoint,
      ready_to_publish: validation.valid && authEndpoint.ok,
      published: false,
      verified: false,
      live_entry: null,
    }
  }

  let wroteServerJson = false
  if (options.writeServerJson && serverJsonPath) {
    writeFileSync(serverJsonPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    wroteServerJson = true
  }

  if (!authEndpoint.ok) {
    throw new CliExecutionError({
      code: 'MCP_REGISTRY_AUTH_ENDPOINT_FAILED',
      category: 'remote',
      reason: authEndpoint.error ?? `/.well-known/mcp-registry-auth failed at ${authEndpoint.url}.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      hint: 'Mount `mountHonoMcpEndpoints(app, config)` from `@aisaaskit/agent/mcp-server` and configure `MCP_REGISTRY_PUBLIC_KEY` before publishing.',
    })
  }

  const rawPrivateKey = await options.resolvePrivateKey()
  let privateKey: KeyObject
  let derivedPubKeyBase64: string
  try {
    privateKey = parseEd25519PrivateKey(rawPrivateKey)
    derivedPubKeyBase64 = deriveEd25519PublicKeyBase64(privateKey)
  } catch (err) {
    throw new CliExecutionError({
      code: 'MCP_REGISTRY_INVALID_PRIVATE_KEY',
      category: 'authorization',
      reason: `Invalid Ed25519 private key: ${err instanceof Error ? err.message : String(err)}.`,
      exitCode: EXIT_CODES.INVALID_ARGS,
    })
  }

  if (authEndpoint.public_key_base64 && derivedPubKeyBase64 !== authEndpoint.public_key_base64) {
    throw new CliExecutionError({
      code: 'MCP_REGISTRY_KEY_MISMATCH',
      category: 'authorization',
      reason: `Vault Ed25519 private key does not match the public key served at ${authEndpoint.url}.`,
      exitCode: EXIT_CODES.EXECUTION_FAILED,
      hint: 'Update MCP_REGISTRY_PUBLIC_KEY on the site worker or update mcp_registry_ed25519_private_key in Console Vault.',
    })
  }
  authEndpoint.key_matches_private_key = true

  const authRes = await authenticateMcpRegistryHttp({
    registryUrl,
    domain,
    privateKey,
    fetchImpl,
  })

  await publishToMcpRegistry({
    registryUrl,
    registryToken: authRes.registry_token,
    manifest,
    fetchImpl,
  })

  const liveEntry = await verifyMcpRegistryLiveEntry({
    registryUrl,
    name: manifest.name,
    version: manifest.version,
    retryDelayMs: options.verifyRetryDelayMs ?? 1500,
    fetchImpl,
  })

  return {
    app_id: options.app.app_id,
    env: options.env,
    dry_run: false,
    registry_url: registryUrl,
    domain,
    server_json_path: serverJsonPath,
    wrote_server_json: wroteServerJson,
    server_json: manifest,
    validation,
    auth_endpoint: authEndpoint,
    ready_to_publish: true,
    published: true,
    verified: liveEntry !== null,
    live_entry: liveEntry,
  }
}

export const PROMOTE_MCP_REGISTRY_SPEC: CommandSpec = {
  id: 'growth.promote.mcp-registry',
  path: ['growth', 'promote', 'mcp-registry'],
  summary:
    'Generate & validate 2025-12-11 server.json, verify /.well-known/mcp-registry-auth, authenticate via Vault Ed25519 HTTP auth, publish to Official MCP Registry, and verify live listing',
  risk: 'medium',
  effects: { local: 'write', remote: 'write' },
  auth: 'optional',
  permissions: ['dashboard.read', 'network.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)',
      },
      dir: { type: 'string', description: 'Local project directory' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target environment (default: production)',
      },
      'dry-run': {
        type: 'boolean',
        description:
          'Generate & validate 2025-12-11 server.json and check /.well-known/mcp-registry-auth without publishing',
      },
      'site-url': { type: 'string', description: 'Explicit site URL override (e.g. https://aisaaskit.app)' },
      'mcp-url': { type: 'string', description: 'Explicit Streamable HTTP MCP endpoint URL override' },
      name: {
        type: 'string',
        description: 'Reverse-DNS MCP server slug (e.g. app.aisaaskit/docs)',
      },
      title: { type: 'string', description: 'Human-readable MCP server title' },
      description: {
        type: 'string',
        description: 'MCP server description (must be <= 100 characters)',
      },
      version: { type: 'string', description: 'Semver version to publish (e.g. 0.3.33)' },
      repository: { type: 'string', description: 'Optional public repository URL (e.g. GitHub)' },
      'server-json': {
        type: 'string',
        description: 'Path to existing server.json to load/validate (default: <dir>/server.json)',
      },
      write: {
        type: 'boolean',
        description: 'Write the validated 2025-12-11 server.json to disk',
      },
      'registry-url': {
        type: 'string',
        description: `Official MCP Registry base URL (default: ${OFFICIAL_MCP_REGISTRY_URL})`,
      },
      'credential-key': {
        type: 'string',
        description: `Console Vault key for Ed25519 private key (default: ${DEFAULT_MCP_REGISTRY_CREDENTIAL_KEY})`,
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      app_id: { type: 'string' },
      env: { type: 'string' },
      dry_run: { type: 'boolean' },
      registry_url: { type: 'string' },
      domain: { type: 'string' },
      server_json: { type: 'object' },
      validation: { type: 'object' },
      auth_endpoint: { type: 'object' },
      ready_to_publish: { type: 'boolean' },
      published: { type: 'boolean' },
      verified: { type: 'boolean' },
      live_entry: { type: ['object', 'null'] },
    },
  },
  useWhen: [
    'Publishing or updating a Streamable HTTP MCP server on the Official MCP Registry (registry.modelcontextprotocol.io)',
    'Pre-validating 2025-12-11 server.json and /.well-known/mcp-registry-auth with --dry-run',
  ],
  avoidWhen: [
    'Submitting to general SaaS directories or social channels (use `aisaaskit growth promote kit` or `gap`)',
  ],
  examples: [
    'aisaaskit growth promote mcp-registry --project aisaaskit-site --env production --dry-run --json',
    'aisaaskit growth promote mcp-registry --project aisaaskit-site --env production --json',
  ],
}

export async function handlePromoteMcpRegistryCommand(
  ctx: CommandContext,
  app: PromoteAppContext,
  env: ConsoleTargetEnv,
) {
  const projectDir = ctx.projectDir ?? getStringFlag(ctx.flags, 'dir') ?? ctx.cwd
  const dryRun = Boolean(ctx.dryRun || getBooleanFlag(ctx.flags, 'dry-run'))
  const credentialKey =
    getStringFlag(ctx.flags, 'credential-key')?.trim() || DEFAULT_MCP_REGISTRY_CREDENTIAL_KEY

  const result = await runPromoteMcpRegistry({
    app,
    projectDir,
    env,
    dryRun,
    registryUrl: getStringFlag(ctx.flags, 'registry-url'),
    credentialKey,
    serverJsonPath: getStringFlag(ctx.flags, 'server-json'),
    writeServerJson: getBooleanFlag(ctx.flags, 'write'),
    explicitName: getStringFlag(ctx.flags, 'name'),
    explicitTitle: getStringFlag(ctx.flags, 'title'),
    explicitDescription: getStringFlag(ctx.flags, 'description'),
    explicitVersion: getStringFlag(ctx.flags, 'version'),
    explicitMcpUrl: getStringFlag(ctx.flags, 'mcp-url'),
    explicitWebsiteUrl: getStringFlag(ctx.flags, 'site-url'),
    explicitRepositoryUrl: getStringFlag(ctx.flags, 'repository'),
    resolvePrivateKey: () => resolveMcpRegistryPrivateKey(ctx, env, credentialKey),
  })

  const notices: string[] = []
  if (result.validation.warnings.length > 0) {
    notices.push(...result.validation.warnings)
  }
  if (result.dry_run && !result.auth_endpoint.ok && result.auth_endpoint.error) {
    notices.push(`auth_endpoint_not_ready: ${result.auth_endpoint.error}`)
  }
  if (result.published && !result.verified) {
    notices.push(
      `Published ${result.server_json.name}@${result.server_json.version}, but live registry search did not return it yet (eventual consistency).`,
    )
  }

  return okResult('growth.promote.mcp-registry', result, {
    notices: notices.length > 0 ? notices : undefined,
  })
}
